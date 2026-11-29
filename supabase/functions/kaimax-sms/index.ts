// kaimax-sms: kaimax からのSMS送信（メディア4u Aurora SMS CONSOLE / sms-console.jp）。2026/11/29〜
//  - スタッフ(ダッシュボード): POST { action, payload } + Authorization: Bearer <Supabaseのアクセストークン>
//      sms_config（設定済みか） / sms_send（送信） / sms_check（その案件の送達結果を今すぐ確認） / sms_optout（SMS停止・解除）
//  - pg_cron: GET /w/<ワーカー鍵>?action=sms_poll（10分ごと。送達結果を取りに行く）
//  - 最後のご案内(s=3)で「今回は見送る」と回答 → DBトリガー kaimax_replies_sms_optout が停止にする
// 認証の考え方は kaimax-api と同じ（スタッフ= team_members/kaimax_allowed_emails、ワーカー= kaimax_worker_keys）
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { ...cors, "content-type": "application/json; charset=utf-8" } });
const t = (v: unknown) => String(v ?? "").trim();
async function sha256(s: string) { const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join(""); }
async function audit(actor: string, action: string, case_no: number | null, payload: unknown) {
  await sb.from("kaimax_audit").insert({ actor, action, case_no, payload });
}
async function byNo(no: number) {
  const { data } = await sb.from("kaimax_cases").select("*").eq("case_no", no).is("deleted_at", null).maybeSingle();
  return data;
}

// ---------- SMS送信（メディア4u Aurora SMS CONSOLE / sms-console.jp）2026/11/29〜 ----------
// 認証は Basic（kaimax 専用のユーザー権限アカウントのID・API用パスワード）。Edge Function シークレット AURORA_SMS_USER / AURORA_SMS_PASS
// 送信: POST /api/（個別方式）。本文の {URL} に短縮URL（回答ページ）が入る。結果: POST /api5/（個別方式）を pg_cron から smsPoll で取りに行く
const SMS_BASE = "https://www.sms-console.jp";
const REPLY_BASE = "https://kaimax-indio.vercel.app/reply.html";
const SMS_MIDDLE = new Set(["送信中", "処理中", "送信前", "未送信", "一時停止", "承認待ち"]);
// 中間にも最終にもなる状態（圏外・NW障害・その他失敗）。何度か見直してから確定とする
const SMS_MAYBE = /圏外|NW障害|その他失敗|その他不明/;
const SMS_OPTOUT = new Set(["配信停止希望", "403"]);
const SMS_ERR: Record<string, string> = {
  "401": "SMSの認証エラーです（ID・パスワードを確認してください）", "402": "送信上限に達しています（メディア4uへ連絡が必要）",
  "555": "SMS側でIPがブロックされています（メディア4uへ連絡が必要）", "666": "認証エラーが続いています（このままだとIPがブロックされます）",
  "557": "SMS側のIP制限で送れません（メディア4uでIP制限の解除が必要）", "560": "電話番号が携帯番号として受け付けられませんでした",
  "585": "本文が受け付けられませんでした（空・長すぎるなど）", "590": "URLが受け付けられませんでした", "592": "SMSの送信許可時間外です",
  "624": "同じ送信IDが使われています（もう一度押してください）", "503": "SMS側が混み合っています（少し待ってもう一度）",
};
function smsAuth() {
  const u = Deno.env.get("AURORA_SMS_USER"), pw = Deno.env.get("AURORA_SMS_PASS");
  return u && pw ? "Basic " + btoa(`${u}:${pw}`) : null;
}
async function smsCall(path: string, fields: Record<string, string>) {
  const auth = smsAuth();
  if (!auth) throw new Error("SMS送信の設定（ID・パスワード）がまだ登録されていません");
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000);
  try {
    const r = await fetch(SMS_BASE + path, { method: "POST", headers: { Authorization: auth }, body: fd, signal: ctl.signal });
    const text = (await r.text()).trim();
    let lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    try { const j = JSON.parse(text); if (j && typeof j === "object" && (j.result ?? j.status) != null) lines = [String(j.result ?? j.status)]; } catch { /* 文字のまま */ }
    // 返事はコードだけ（例 "200"）。本文が空ならHTTPのステータスをコードとみなす
    const code = /^\d{3}$/.test(lines[0] || "") ? lines[0] : String(r.status);
    return { code, lines };
  } finally { clearTimeout(tm); }
}
// 認証エラー(401)が続くとIPがブロックされる（10回）。直近1時間に3回あれば送信も確認も止める
async function smsAuthBlocked() {
  const since = new Date(Date.now() - 3600000).toISOString();
  const { count } = await sb.from("kaimax_audit").select("id", { count: "exact", head: true }).eq("action", "sms_auth_error").gte("at", since);
  return (count ?? 0) >= 3;
}
function jstNextMorning() {
  // 翌朝9時（JST）
  const now = new Date(Date.now() + 9 * 3600000);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  return d.toISOString();
}
function smsNextCheck(status: string, count: number, sentAt: string): string | null {
  const ageH = (Date.now() - Date.parse(sentAt)) / 3600000;
  if (ageH > 48) return null; // 2日たったら見るのをやめる
  if (status === "送信済") return count >= 3 ? null : jstNextMorning(); // ページを開いたか（リダイレクト）を翌朝もう一度見る
  if (SMS_MIDDLE.has(status) || SMS_MAYBE.test(status)) return count >= 5 ? null : new Date(Date.now() + 2 * 3600000).toISOString();
  return null; // それ以外は最終
}
async function smsCheckRow(row: Record<string, any>) {
  const { code, lines } = await smsCall("/api5/", { smsid: row.smsid });
  const upd: Record<string, unknown> = { checked_at: new Date().toISOString(), check_count: (row.check_count || 0) + 1 };
  if (code === "401" || code === "666") { await audit("system", "sms_auth_error", row.case_no, { code }); upd.next_check_at = new Date(Date.now() + 3600000).toISOString(); }
  else if (code !== "200") { upd.error = `結果の取得に失敗（${code}）`; upd.next_check_at = (upd.check_count as number) >= 6 ? null : new Date(Date.now() + 3600000).toISOString(); }
  else {
    const st = (lines[1] || "").trim();
    const fin = (lines[2] || "").trim(); // 「中間／最終ステータス表示」オプションが有効なときだけ入る
    upd.status = st || row.status;
    upd.error = null;
    let next = smsNextCheck(st, upd.check_count as number, row.sent_at);
    if (fin === "最終" && st !== "送信済") next = null;
    upd.next_check_at = next;
    upd.final = next === null;
    if (SMS_OPTOUT.has(st)) await sb.from("kaimax_cases").update({ sms_optout: true, sms_optout_at: new Date().toISOString(), sms_optout_reason: st === "403" ? "SMS送信除外リスト" : "配信停止URLを押した" }).eq("id", row.case_id).eq("sms_optout", false);
  }
  await sb.from("kaimax_sms").update(upd).eq("id", row.id);
  return upd;
}
async function smsPoll(caseId: number | null) {
  if (!smsAuth()) return { status: "success", checked: 0, message: "SMS未設定" };
  if (await smsAuthBlocked()) return { status: "error", message: "認証エラーが続いているため確認を止めています" };
  let q = sb.from("kaimax_sms").select("*").not("next_check_at", "is", null).order("next_check_at").limit(30);
  q = caseId ? q.eq("case_id", caseId) : q.lte("next_check_at", new Date().toISOString());
  const { data } = await q;
  let n = 0;
  for (const row of data ?? []) { try { await smsCheckRow(row); n++; } catch (_e) { /* 通信失敗は次の回に */ } }
  return { status: "success", checked: n };
}
async function smsAction(action: string, p: Record<string, unknown>, actor: string) {
  if (action === "sms_config") return { status: "success", enabled: !!smsAuth() };
  const no = parseInt(t(p.no));
  const c = no ? await byNo(no) : null;
  if (!c) return { status: "error", message: "案件が見つかりません" };
  if (action === "sms_optout") {
    const on = p.optout === true;
    await sb.from("kaimax_cases").update({ sms_optout: on, sms_optout_at: on ? new Date().toISOString() : null, sms_optout_reason: on ? (t(p.reason).slice(0, 50) || "手動") : null }).eq("id", c.id);
    await audit(actor, "sms_optout", no, { optout: on, reason: t(p.reason) });
    return { status: "success", message: on ? "この案件へのSMSを止めました" : "SMSの停止を解除しました" };
  }
  if (action === "sms_check") { const r = await smsPoll(c.id); return { ...r, message: "送達結果を確認しました" }; }
  // ---- sms_send ----
  if (c.sms_optout) return { status: "error", message: `この案件はSMS停止中です（${c.sms_optout_reason || "停止"}）` };
  const mobile = t(c.tel).replace(/[^\d]/g, "");
  if (!/^0[6789]0\d{8}$|^020\d{8}$/.test(mobile)) return { status: "error", message: "電話番号が携帯番号ではないため、SMSを送れません" };
  const body = t(p.text).replace(/\r\n?/g, "\n");
  if (!body || body.length > 660) return { status: "error", message: "本文が空か、長すぎます" };
  if (await smsAuthBlocked()) return { status: "error", message: "SMSの認証エラーが続いているため、送信を止めています" };
  const { data: recent } = await sb.from("kaimax_sms").select("id").eq("case_id", c.id).gte("sent_at", new Date(Date.now() - 60000).toISOString()).limit(1);
  if (recent && recent.length) return { status: "error", message: "1分以内に同じ案件へ送っています。少し待ってください" };
  const stage = ["1", "2", "3", "r", "4"].includes(t(p.stage)) ? t(p.stage) : "1";
  const fields: Record<string, string> = { mobilenumber: mobile, smstext: body, smsid: `k${c.case_no}t${Date.now().toString(36)}` };
  if (body.includes("{URL}")) fields.originalurl = `${REPLY_BASE}?t=${c.reply_token}${stage !== "1" && stage !== "4" ? "&s=" + stage : ""}`;
  let res;
  try { res = await smsCall("/api/", fields); } catch (e) { return { status: "error", message: String((e as Error).message || e) }; }
  if (res.code === "401" || res.code === "666") await audit("system", "sms_auth_error", no, { code: res.code });
  const ok = res.code === "200";
  await sb.from("kaimax_sms").insert({
    case_id: c.id, case_no: c.case_no, smsid: fields.smsid, mobile, body, template: t(p.template).slice(0, 60) || null, stage,
    api_code: res.code, status: ok ? "受付" : null, final: !ok, error: ok ? null : (SMS_ERR[res.code] || `送信できませんでした（${res.code}）`),
    sent_by: actor, next_check_at: ok ? new Date(Date.now() + 30 * 60000).toISOString() : null,
  });
  await audit(actor, "sms_send", no, { smsid: fields.smsid, code: res.code, template: t(p.template), stage });
  return ok ? { status: "success", message: "SMSを送信しました（届いたかは30分ほどで分かります）" } : { status: "error", message: SMS_ERR[res.code] || `送信できませんでした（${res.code}）` };
}

async function staffActor(req: Request): Promise<string | null> {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data.user) return null;
  const { data: m } = await sb.from("team_members").select("email, role, division, divisions, active").eq("id", data.user.id).maybeSingle();
  if (m && m.active && (m.role === "admin" || m.division === "vehicle_sales" || (m.divisions || []).includes("vehicle_sales"))) {
    return m.email || data.user.email || data.user.id;
  }
  // kaimax 専用の許可リスト（HUBの team_members に居ない人・共用アカウント）
  const email = (data.user.email || "").toLowerCase();
  if (!email || !data.user.email_confirmed_at) return null;
  const { data: a } = await sb.from("kaimax_allowed_emails").select("email").eq("email", email).eq("active", true).maybeSingle();
  return a ? email : null;
}
async function isWorker(key: string) {
  if (!key) return false;
  const { data } = await sb.from("kaimax_worker_keys").select("id").eq("key_sha256", await sha256(key)).eq("active", true).maybeSingle();
  return !!data;
}


Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = new URL(req.url);
    if (req.method === "GET") {
      if (url.searchParams.get("action") === "sms_poll") {
        const pathKey = (url.pathname.match(/\/w\/([^/?#]+)/) || [])[1] || "";
        if (!(await isWorker(decodeURIComponent(pathKey)))) return json({ status: "error", message: "認証エラー" });
        return json(await smsPoll(null));
      }
      return json({ status: "ok", message: "kaimax-sms" });
    }
    let body: { action?: string; payload?: Record<string, unknown> } = {};
    try { body = JSON.parse(await req.text()); } catch { return json({ status: "error", message: "JSONが不正です" }); }
    const action = t(body.action);
    if (!["sms_config", "sms_send", "sms_check", "sms_optout"].includes(action)) return json({ status: "error", message: "不明なアクション: " + action });
    const actor = await staffActor(req);
    if (!actor) return json({ status: "error", message: "認証エラー（ログインし直してください）" });
    return json(await smsAction(action, body.payload || {}, actor));
  } catch (e) {
    return json({ status: "error", message: String((e as Error).message || e) });
  }
});
