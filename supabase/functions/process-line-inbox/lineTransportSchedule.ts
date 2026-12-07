import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import type { LineQuickReplyAction } from "../_shared/lineMessaging.ts";
import { scheduleDateInquiry } from "./lineConversation.ts";
import { parseLineSchedulePage } from "./lineSchedulePage.ts";
import { formatScheduleDate } from "./scheduleLanguage.ts";

const LABELS = { pickup: "お迎え", dropoff: "送り", both: "送り迎え" } as const;
const WORDS: Record<string, string> = { きょう: "今日", あした: "明日", あさって: "明後日", きのう: "昨日", こんしゅう: "今週", らいしゅう: "来週", よてい: "予定", おしえて: "教えて", みせて: "見せて", しりたい: "知りたい", だれ: "誰" };
type Leg = keyof typeof LABELS;
export type TransportSchedule = { startDate: string; endDate: string; leg: Leg };
type ScheduleRow = { date: string; due_at: string | null; leg: Exclude<Leg, "both">; assignee: string };

export function transportScheduleInquiry(text: string, now: Date): TransportSchedule | "invalid_date" | null {
  const value = text.normalize("NFKC").replace(/\s+/gu, "").replace(/[。.!！?？]+$/u, "")
    .replace(/^(?:違う|いや|そうじゃなくて)[、,]*/u, "")
    .replace(/きょう|あした|あさって|きのう|こんしゅう|らいしゅう|よてい|おしえて|みせて|しりたい|だれ/gu,
      (word) => WORDS[word] ?? word);
  const match = value.match(/^(今週|来週|今日|明日|明後日|昨日|(?:(?:\d{4})(?:[/-]|年))?\d{1,2}(?:[/-]|月)\d{1,2}日?(?:\([月火水木金土日]\))?)?(?:の|は|[、,])?(送り迎え|送りとお?迎え|送迎|お?迎え|お?むかえ|送り|おくり)(?:の?(?:予定|担当))?(?:は|を|が)?(?:教えて(?:ください|下さい)?|見せて(?:ください|下さい)?|知りたい|見たい|確認したい|誰(?:ですか|だっけ)?|何時(?:ですか|だっけ)?|どうなってる|どうなっていますか|一覧)?$/u);
  if (!match) return null;
  const [, day, topic] = match;
  const leg = /^(?:送り迎え|送りとお?迎え|送迎)$/u.test(topic) ? "both" : /^(?:送り|おくり)$/u.test(topic) ? "dropoff" : "pickup";
  const today = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
  const midnight = new Date(`${today}T00:00:00Z`);
  const offset = (days: number) => new Date(midnight.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  if (day === "今週" || day === "来週") {
    const monday = -((midnight.getUTCDay() + 6) % 7) + (day === "来週" ? 7 : 0);
    return { startDate: offset(monday), endDate: offset(monday + 6), leg };
  }
  const date = day === "明日" ? offset(1) : day === "明後日" ? offset(2) : day === "昨日" ? offset(-1)
    : !day || day === "今日" ? today : scheduleDateInquiry(`${day}の予定`, today);
  return date ? { startDate: date, endDate: date, leg } : "invalid_date";
}

export function parseTransportScheduleRefresh(fields: Record<string, string>): TransportSchedule | null {
  const leg = fields.leg;
  if (leg !== "pickup" && leg !== "dropoff" && leg !== "both") return null;
  const range = parseLineSchedulePage({ ...fields, action: "schedule_page", page: "0" });
  return range ? { startDate: range.startDate, endDate: range.endDate, leg } : null;
}

export async function loadTransportSchedule(client: SupabaseClient, actorId: string, range: TransportSchedule): Promise<string> {
  const { data, error } = await client.rpc("server_read_line_transport_schedule", {
    p_actor_id: actorId, p_start_date: range.startDate, p_end_date: range.endDate, p_leg: range.leg,
  });
  if (error || !Array.isArray(data)) throw new Error(error?.message ?? "INVALID_TRANSPORT_SCHEDULE");
  const dateRange = [range.startDate, ...(range.startDate === range.endDate ? [] : [range.endDate])].map(formatScheduleDate).join("〜");
  const lines = (data as ScheduleRow[]).map((row) => {
    const time = row.due_at ? new Intl.DateTimeFormat("ja-JP", {
      timeZone: "Asia/Tokyo", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).format(new Date(row.due_at)) : "時刻未定";
    return `${formatScheduleDate(row.date)} ${time}${range.leg === "both" ? ` ${LABELS[row.leg]}` : ""}　${row.assignee}`;
  });
  return `${LABELS[range.leg]}の予定（${dateRange}）\n\n${lines.join("\n") || "この期間の予定はありません。"}`;
}

export function refreshTransportSchedule(range: TransportSchedule): LineQuickReplyAction {
  return {
    type: "postback", label: "最新を表示", displayText: "最新を表示",
    data: new URLSearchParams({ action: "transport_schedule", start: range.startDate, end: range.endDate, leg: range.leg }).toString(),
  };
}
