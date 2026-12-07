import { matchChild, pendingChild, resolveChild } from './nurseryChildReply.ts';
import { isLineAssignmentAcceptanceReady, requestTransitionArgs } from '../_shared/requestTransition.ts';
// verify_jwt=false — worker class (see supabase/config.toml +
// EDGE_FUNCTION_AUTH_MATRIX.md "Worker"). docs/design/v6/06_LINE_INTEGRATION.md
// #3 "Worker process-line-inbox every 1 min handles parse/action."
//
// Scope (WP6): drains private.webhook_inbox (lease/reclaim/dead-letter via
// server_tx_claim/complete/fail_webhook_inbox_*, 20260819000041), resolves
// the sending LINE user to a Family Ops actor via
// private.line_user_links (server_tx_resolve_line_actor), and turns each
// event into one of:
//   - a link-token claim (an unauthenticated text message whose body is
//     exactly a pasted link token — the one path that runs before an actor
//     exists; #2 "verified LINE webhook source.userIdを取得")
//   - a postback: pending-action confirm/cancel (#9 "Confirmation postback
//     itself never performs external side-effect inline; it marks confirmed
//     then worker executes"), or a low-risk deterministic direct-execute
//     mutation (#9 "Routine 完了 postbacks may call user mutation Edge
//     directly because the action/resource is explicit and standard
//     idempotency applies") — here, task completion.
//   - free text: the small deterministic grammar in ./parser.ts. Anything
//     outside that grammar becomes a 'draft' pending_action
//     (action_type='needs_pwa_review') for PWA follow-up — never
//     auto-confirmed (#9 "must preview first").
//
// Every action this worker takes on behalf of an already-linked user derives
// its mutation operation_id deterministically from the LINE webhook event's
// own provider_event_id (see deterministicOperationId below), so redelivery
// of the same event — whether LINE's own retry or this worker reclaiming a
// stale lease after a crash — always replays the same
// private.mutation_receipts / private.pending_actions row instead of
// double-executing (#13 "duplicate webhook -> one mutation"; #14 "user taps
// same postback twice -> mutation receipt replay").
//
// Routine-session checklist automation uses the same canonical reconciliation
// command from LINE and PWA. Q64's individual LINE actions are the seven
// distinct outcomes: complete / partner_handled / failed / skip / cancelled /
// rescheduled / unknown. "次へ" remains non-mutating.
import {
  createServiceRoleClient,
  requireWorkerToken,
} from "../_shared/auth.ts";
import { attachCanonicalConciergeDuplicate } from "../_shared/conciergeDuplicateMatch.ts";
import { jsonResponse, withServiceHandler } from "../_shared/handler.ts";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";
import {
  daypartLabel,
  daypartToLocalTime,
  isPickupAssignmentChangeText,
} from "./lineIntent.ts";
import {
  buildIntentClarificationFlex,
  buildLineAddFlex,
  buildLineManagementFlex,
  buildLineMenuFlex,
  buildMissingTitleFlex,
  buildMultiIntentPreviewFlex,
} from "./lineUxBuilders.ts";
import {
  decomposeLineConversationCandidates,
  type LineMultiIntentPendingCandidate,
} from "./lineMultiIntent.ts";
import { replyOrEnqueuePush as sendLineMessage } from "../_shared/lineMessaging.ts";
import type { LineQuickReplyAction } from "../_shared/lineMessaging.ts";
import { resolveHouseholdCandidate } from "../_shared/resolveHouseholdCandidate.ts";
import {
  buildItemPromptText,
  buildItemQuickReply,
  buildStaleSessionText,
  pickNextUnfinished,
  type RoutineSessionItem,
} from "./routineItemFlow.ts";
import {
  buildAssignmentAcceptanceConfirmFlex,
  buildAssignmentSenderPreviewFlex,
  buildPendingActionPreviewFlex,
  rewritePickupRequest,
} from "../_shared/lineMessageBuilders.ts";
import { resolveJapanesePickupDate } from "../_shared/pickupDate.ts";
import {
  missingRoleQuickReplies,
  missingRoleRecoveryText,
} from "./linePartnerInviteFlow.ts";
import {
  completionHint,
  conversationalScheduleLead,
  type LineCreationKind,
  isAssistantAddressCorrection,
  isLineCorrectionCue,
  lineConversationalReplacementTitle,
  lineCreationStarterKind,
  isFixedShortcutText,
  lineLinkWelcomeText,
  lineNonMutationDisposition,
  linePendingFollowUpKind,
  linePendingFollowUpKindForContext,
  menuQuickReplies,
  normalizeHiraganaMamaRole,
  pendingConfirmationMessage,
  eventCalendarChoiceReply,
  anchorAskedScheduleDate,
  scheduleDateInquiry,
  readOnlyLineIntent,
  transportAssignmentCorrectionCode,
} from "./lineConversation.ts";
import {
  ambiguousAddresseeReply,
  buildAssistantConversationReply,
} from "./lineAssistantConversation.ts";
import {
  clearLineRequestContext,
  preservesRequestTopic,
  tryHandleLineMustCompletePostback,
  tryHandleLineMustCompleteText,
} from "./lineMustComplete.ts";
import { loadLineSchedulePage, parseLineSchedulePage } from "./lineScheduleFlow.ts";
import { loadTransportSchedule, parseTransportScheduleRefresh, refreshTransportSchedule, type TransportSchedule, transportScheduleInquiry } from "./lineTransportSchedule.ts";
import { completeLineSubtask, recordLineProgress } from "./lineTaskProgress.ts";
import { openSavedTaskCorrection, tryHandleSavedTaskCorrectionPostback } from "./lineSavedTaskCorrection.ts";
import {
  completeTaskAndReply,
  parseCodmonSentReport,
  reopenTaskAndReply,
  couldNotDoAndReply,
  undoCouldNotDoAndReply,
  tryHandleCompletionReport,
  type CompletionContext,
} from "./lineCompletionReport.ts";
import { answerShoppingList, tryHandleShoppingListQuestion } from "./lineShoppingList.ts";
import { handleShoppingEdit, parseShoppingEdit } from "./lineShoppingEdit.ts";
import { buildQuickShoppingAddedMessage, isQuickShoppingInput, type QuickShoppingUndoResult, quickShoppingUndoReply } from "./lineQuickShopping.ts";
import { type DraftSpec, draftToPending, isScheduleDate, type ScheduleRange, evaluateUnderstanding, makeGeminiProvider, rejectedPartialPlanNeedsClarification, resolveUnderstandModel, runPlan, UNDERSTAND_THINKING_LEVEL, understandLineText } from "./lineUnderstand.ts";
import type { GeminiThinkingLevel } from "../_shared/gemini.ts";
import { loadSnapshot, logLineTurn, markUnderstandModelBusy, reserveAiCall, understandEnabled, understandModelSetting } from "./lineRouterWiring.ts";
import { formatScheduleDate, inferredNight, leadingScheduleDates } from './scheduleLanguage.ts';
import { completionDate, tryHandleDayCompletion } from './lineDayCompletion.ts';
import { hidePartnerWorkSections, loadTodayTaskBlock, mergeTodayBrief } from "./lineTodayTasks.ts";
import { resolveLineTransportAssignment } from "./lineTransportAssignment.ts";
import { transportConsultChoices, validTransportConsultChoice } from "./lineTransportConsult.ts";
import { parseTransportAssignmentCorrection } from "../_shared/transportAssignmentIntent.ts";
import { detectTransportAssignmentPending } from "../_shared/transportAssignmentDraft.ts";
import { groundLineSourceDate } from "../_shared/lineSourceDate.ts";
import { resolveTransportCorrectionContext } from "./lineTransportCorrectionContext.ts";
import {
  handleLineTransportPreviewPostback,
  handleLineTransportPreviewText,
  openLineTransportPreview,
} from "./lineTransportPreviewFlow.ts";
import {
  purchaseAllAndReply,
  purchaseShoppingItemAndReply,
  buyPartOfShoppingItemAndReply,
  purchaseShoppingItemByIdAndReply,
  reopenShoppingItemAndReply,
  tryHandleShoppingPurchaseReport,
} from "./lineShoppingPurchase.ts";
import {
  appendTodayDetailLinks,
  todayContextQuickReplies,
} from "./lineTodayUx.ts";

const WORKER_ID = `process-line-inbox:${crypto.randomUUID()}`;
const BATCH_LIMIT = Number(Deno.env.get("LINE_INBOX_BATCH_LIMIT") ?? "25");
const LEASE_SECONDS = Number(Deno.env.get("LINE_INBOX_LEASE_SECONDS") ?? "55");
const MAX_ATTEMPTS = Number(Deno.env.get("LINE_INBOX_MAX_ATTEMPTS") ?? "5");
const RETRY_DELAY_SECONDS = Number(
  Deno.env.get("LINE_INBOX_RETRY_DELAY_SECONDS") ?? "30",
);
const PENDING_ACTION_TTL_MINUTES = Number(
  Deno.env.get("LINE_PENDING_ACTION_TTL_MINUTES") ?? "30",
);
import { findLinkToken, FOLLOW_UNLINKED_TEXT, LINK_REJECTED_TEXT, NOT_LINKED_TEXT } from "./lineLinkToken.ts";

interface LineActor {
  user_id: string;
  household_id: string;
}

interface WebhookInboxItem {
  id: string;
  provider_event_id: string;
  source_external_user_id: string | null;
  payload: {
    type?: string;
    timestamp?: number;
    message?: { type?: string; text?: string };
    postback?: { data?: string; params?: { datetime?: string; date?: string; time?: string } };
    replyToken?: string;
  };
  attempts: number;
  lease_token: string;
}

async function deterministicOperationId(...parts: string[]): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(parts.join("|")),
    ),
  );
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0") + hex.slice(18, 20),
    hex.slice(20, 32),
  ].join("-");
}

function parsePostbackData(data: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(data).entries()) out[key] = value;
  return out;
}

async function resolveActor(client: SupabaseClient, lineUserId: string | null): Promise<LineActor | null> {
  if (!lineUserId) return null;
  const { data, error } = await client.rpc("server_tx_resolve_line_actor", {
    p_source_external_user_id: lineUserId,
  });
  if (error) {
    console.error("process-line-inbox: resolve actor failed", error.message);
    return null;
  }
  return (data as LineActor | null) ?? null;
}

type LinkTokenClaim = "not_token" | "claimed" | "rejected";

async function tryClaimLinkToken(
  client: SupabaseClient,
  sourceExternalUserId: string | null,
  text: string,
): Promise<LinkTokenClaim> {
  const token = findLinkToken(text);
  if (!token || !sourceExternalUserId) return "not_token";
  const { error } = await client.rpc("server_tx_claim_line_link_token", {
    p_source_external_user_id: sourceExternalUserId,
    p_raw_token: token,
  });
  if (error) {
    console.warn("process-line-inbox: link token claim rejected", error.message);
    return "rejected";
  }
  return "claimed";
}

// Every reply also goes into the conversation record, so the next message can be read
// in the light of what the bot just said (lineContextRouter.ts).
async function replyOrEnqueuePush(
  client: SupabaseClient,
  args: Parameters<typeof sendLineMessage>[1],
): Promise<Awaited<ReturnType<typeof sendLineMessage>>> {
  const result = await sendLineMessage(client, args);
  if (result !== "no_channel") {
    await logLineTurn(client, args.recipientUserId, "assistant", [args.leadingText, args.text].filter(Boolean).join("\n"));
  }
  return result;
}

// Someone not linked yet gets a reply (free; never a push), so a code that did not work is
// not met with silence.
async function replyToUnlinked(client: SupabaseClient, item: WebhookInboxItem, text: string): Promise<void> {
  if (!item.payload.replyToken) return;
  await sendLineMessage(client, {
    replyToken: item.payload.replyToken,
    lineUserId: null,
    householdId: "",
    recipientUserId: "",
    text,
  });
}

async function sendConfirmation(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
  quickReplyItems?: LineQuickReplyAction[],
): Promise<void> {
  const result = await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text,
    quickReplyItems,
    dedupKey: `line-reply-fallback:${item.provider_event_id}`,
  });
  if (result === "no_channel") {
    console.warn("process-line-inbox: confirmation reply/push both unavailable", { id: item.id });
  }
}

function jstWeekRange(): { start: string; end: string } {
  const today = jstIsoDateOffset(0);
  const date = new Date(`${today}T00:00:00Z`);
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() + (day === 0 ? -6 : 1 - day));
  const end = new Date(date);
  end.setUTCDate(end.getUTCDate() + 6);
  return { start: date.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) };
}

async function sendLineSchedule(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  requested: ScheduleRange,
  leadingText?: string,
): Promise<void> {
  // One specific day (「10/24の予定」). Today and tomorrow keep their own fuller replies.
  const day = isScheduleDate(requested)
    ? anchorAskedScheduleDate(requested, jstIsoDateOffset(0), item.payload.message?.text ?? "")
    : null;
  const kind = day === jstIsoDateOffset(0) ? "today"
    : day === jstIsoDateOffset(1) ? "tomorrow"
    : day === jstIsoDateOffset(-1) ? "yesterday"
    : day ? "date" : requested as "today" | "tomorrow" | "week" | "yesterday";
  if (kind === "yesterday") {
    // "昨日の作業は？": yesterday's tasks in full, the same way as today's.
    const date = jstIsoDateOffset(-1);
    const block = await loadTodayTaskBlock(client, actor.household_id, actor.user_id, date, false).catch(() => null);
    const link = todayUrlForDate(date, actor.user_id);
    await sendConfirmation(
      client,
      item,
      actor,
      [leadingText, block ? `${formatScheduleDate(date)} のタスク\n\n${block}` : "昨日のタスクを読み込めませんでした。少し待ってからもう一度送ってください。", link]
        .filter(Boolean).join("\n\n"),
      menuQuickReplies(),
    );
    return;
  }
  if (kind === "today") {
  const [rendered, structured] = await Promise.all([
    client.rpc("server_read_line_today_daily_brief", { p_actor_id: actor.user_id }),
    client.rpc("server_read_daily_brief", { p_actor_id: actor.user_id, p_local_date: null }),
  ]);
  if (rendered.error || structured.error) {
    console.error(
      "process-line-inbox: DailyBrief read failed",
      rendered.error?.message ?? structured.error?.message ?? "unknown",
    );
    await sendConfirmation(
      client,
      item,
      actor,
      "今日の状況を読み込めませんでした。少し待ってからもう一度送ってください。",
      menuQuickReplies(),
    );
    return;
  }
  const briefText = typeof rendered.data === "string" && rendered.data.trim()
    ? rendered.data
    : "今日のおうちノート\n\n確認が必要な項目はありません。";
  // Every one of the sender's tasks, done ones included; ordinary partner work stays private.
  const taskBlock = await loadTodayTaskBlock(client, actor.household_id, actor.user_id, jstIsoDateOffset(0))
    .catch(() => null);
  const baseText = taskBlock ? mergeTodayBrief(briefText, taskBlock)
    : `${hidePartnerWorkSections(briefText)}\n\n作業の一覧を読み込めませんでした。送り迎えなどはアプリで確認してください。`;
  const todayText = appendTodayDetailLinks(
    baseText,
    structured.data,
    Deno.env.get("APP_BASE_URL") ?? "",
  );
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: todayText,
    leadingText,
    quickReplyItems: todayContextQuickReplies(structured.data, menuQuickReplies()),
    dedupKey: `line-daily-brief:${item.provider_event_id}`,
  });
  return;
}

  const range = kind === "week"
    ? jstWeekRange()
    : kind === "date" && day
      ? { start: day, end: day }
      : { start: jstIsoDateOffset(1), end: jstIsoDateOffset(1) };
  const title = kind === "week" ? "今週の予定" : kind === "tomorrow" ? "明日の予定" : undefined;
  await sendSchedulePage(client, item, actor, range.start, range.end, 0, leadingText, title);
}

async function sendSchedulePage(
  client: SupabaseClient, item: WebhookInboxItem, actor: LineActor,
  startDate: string, endDate: string, page: number, leadingText?: string, title?: string,
): Promise<void> {
  try {
    const result = await loadLineSchedulePage({
      client, actorId: actor.user_id, householdId: actor.household_id,
      startDate, endDate, page, title, appBaseUrl: Deno.env.get("APP_BASE_URL") ?? "",
    });
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken, lineUserId: item.source_external_user_id,
      householdId: actor.household_id, recipientUserId: actor.user_id,
      text: result.text, message: result.message, leadingText,
      dedupKey: `line-schedule:${item.provider_event_id}`,
    });
  } catch (error) {
    console.error("process-line-inbox: schedule read failed", error instanceof Error ? error.message : "unknown");
    await sendConfirmation(client, item, actor, "予定を読み込めませんでした。少し待ってから、同じ一覧のボタンでもう一度お試しください。", menuQuickReplies());
  }
}

async function sendTransportSchedule(
  client: SupabaseClient, item: WebhookInboxItem, actor: LineActor, range: TransportSchedule,
): Promise<void> {
  let text: string;
  try {
    text = await loadTransportSchedule(client, actor.user_id, range);
  } catch (error) {
    console.error("process-line-inbox: transport schedule read failed", error instanceof Error ? error.message : "unknown");
    text = "送り迎えの予定を読み込めませんでした。少し待ってから最新の予定を表示してください。";
  }
  await sendConfirmation(client, item, actor, text, [refreshTransportSchedule(range)]);
}

async function tryHandleReadOnlyText(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
): Promise<boolean> {
  const askedDate = scheduleDateInquiry(text, jstIsoDateOffset(0));
  if (askedDate) {
    await sendLineSchedule(client, item, actor, askedDate as ScheduleRange, `${formatScheduleDate(askedDate)}の予定を見てみたよ👇`);
    return true;
  }
  const intent = readOnlyLineIntent(text);
  if (!intent) return false;

  const correction = isLineCorrectionCue(text);
  if (correction) {
    const pending = await getLineConversationPending(client, actor, item.source_external_user_id);
    if (pending?.status === "draft") {
      const { error } = await client.rpc("server_tx_cancel_pending_action", {
        p_actor_id: actor.user_id,
        p_pending_action_id: pending.id,
      });
      if (error) {
        console.warn("process-line-inbox: could not clear superseded draft", error.message);
      }
    }
  }

  if (intent === "menu") {
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "おうちノートでできること",
      message: buildLineMenuFlex(Deno.env.get("APP_BASE_URL") ?? ""),
      dedupKey: `line-menu:${item.provider_event_id}`,
    });
  } else if (intent === "input") {
    const base = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/$/, "");
    await sendConfirmation(client, item, actor, base ? `今日の入力はこちらです。\n${base}/today?entry=checkin` : "今日の入力を開いてください。");
  } else if (intent === "add") {
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "追加する内容をそのまま送ってください。",
      message: buildLineAddFlex(),
      dedupKey: `line-add:${item.provider_event_id}`,
    });
  } else if (intent === "share") {
    const base = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/$/, "");
    await sendConfirmation(client, item, actor, base ? `引き継ぎ・共有はこちらです。\n${base}/handovers` : "引き継ぎ・共有を開いてください。");
  } else if (intent === "other") {
    const base = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/$/, "");
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "管理メニューを開きます。",
      message: buildLineManagementFlex(base),
      dedupKey: `line-management:${item.provider_event_id}`,
    });
  } else {
    await sendLineSchedule(
      client,
      item,
      actor,
      intent,
      conversationalScheduleLead(text, intent, correction) ?? undefined,
    );
  }
  return true;
}

interface RoutineSessionRead {
  status: string;
  assignee_id: string;
  can_act: boolean;
  current_session_id: string | null;
  items: RoutineSessionItem[];
}

async function getRoutineSession(client: SupabaseClient, actorId: string, sessionId: string): Promise<RoutineSessionRead | null> {
  const { data, error } = await client.rpc("server_tx_get_routine_session", { p_actor_id: actorId, p_session_id: sessionId });
  if (error) {
    console.error("process-line-inbox: get_routine_session failed", error.message);
    return null;
  }
  return data as RoutineSessionRead;
}

async function sendItemPrompt(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  sessionId: string,
  nextItem: RoutineSessionItem,
  prefixText?: string,
): Promise<void> {
  const text = prefixText ? `${prefixText}\n\n${buildItemPromptText(sessionId, nextItem)}` : buildItemPromptText(sessionId, nextItem);
  await sendConfirmation(client, item, actor, text, buildItemQuickReply(sessionId, nextItem.task_instance_id));
}

async function sendStaleSessionReply(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  sessionId: string,
  currentSessionId: string | null,
): Promise<void> {
  await sendConfirmation(client, item, actor, buildStaleSessionText(currentSessionId, sessionId));
}

type EditablePendingAction = {
  id: string;
  action_type: string;
  normalized_payload: Record<string, unknown>;
  status: string;
  expires_at?: string;
  revision?: number;
};

/** The PWA Today page for that date (?date=), for a LINE list of another day. */
function todayUrlForDate(date: string, forUserId: string): string {
  const base = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/$/, "");
  return base ? `詳しく見る\n${base}/today?date=${date}&for=${encodeURIComponent(forUserId)}` : "";
}

function jstIsoDateOffset(offsetDays: number): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const year = Number(parts.find((p) => p.type === "year")?.value ?? "1970");
  const month = Number(parts.find((p) => p.type === "month")?.value ?? "1");
  const day = Number(parts.find((p) => p.type === "day")?.value ?? "1");
  const d = new Date(Date.UTC(year, month - 1, day + offsetDays));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

async function householdUserForRole(
  client: SupabaseClient,
  householdId: string,
  role: "papa" | "mama",
): Promise<string | null> {
  const { data } = await client.from("household_members").select("user_id").eq("household_id", householdId).eq("family_role", role).maybeSingle();
  return data?.user_id ?? null;
}

async function partnerUserId(client: SupabaseClient, actor: LineActor): Promise<string | null> {
  const { data } = await client.from("household_members").select("user_id").eq("household_id", actor.household_id).neq("user_id", actor.user_id).limit(1).maybeSingle();
  return data?.user_id ?? null;
}

async function getEditablePending(client: SupabaseClient, actor: LineActor, id: string): Promise<EditablePendingAction | null> {
  const { data, error } = await client.rpc("server_tx_get_pending_action", { p_actor_id: actor.user_id, p_pending_action_id: id });
  if (error) return null;
  return data as EditablePendingAction;
}

async function getLineTextEditPending(client: SupabaseClient, actor: LineActor): Promise<EditablePendingAction | null> {
  const { data, error } = await client.rpc("server_tx_get_line_pending_text_edit", { p_actor_id: actor.user_id });
  if (error || !data) return null;
  return data as EditablePendingAction;
}

async function getLineConversationPending(
  client: SupabaseClient,
  actor: LineActor,
  lineUserId: string | null,
): Promise<EditablePendingAction | null> {
  if (!lineUserId) return null;
  const { data, error } = await client.rpc("server_tx_get_line_conversation_pending", { p_actor_id: actor.user_id, p_line_user_id: lineUserId });
  if (error || !data) return null;
  return data as EditablePendingAction;
}

function pendingTitle(pending: EditablePendingAction): string {
  const title = pending.normalized_payload.title;
  return typeof title === "string" && title.trim() ? title.trim() : "さきほどの入力";
}

function isPendingReferentQuestion(text: string): boolean {
  return linePendingFollowUpKind(text) === "referent_question";
}

function isPendingCorrection(text: string): boolean {
  const kind = linePendingFollowUpKind(text);
  return kind === "assistant_repair" || kind === "cancel" || kind === "edit";
}

function pendingStateLabel(status: string): string {
  switch (status) {
    case "draft": return "確認待ち";
    case "confirmed":
    case "queued":
    case "executing": return "確定済み（処理中）";
    case "succeeded": return "登録済み";
    case "cancelled": return "取り消し済み";
    case "expired": return "期限切れ";
    default: return "現在は操作できません";
  }
}

async function tryHandlePendingReferent(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
  knownPending?: EditablePendingAction,
): Promise<boolean> {
  if (!isPendingReferentQuestion(text) && !isPendingCorrection(text)) return false;
  const pending = knownPending ?? await getLineConversationPending(client, actor, item.source_external_user_id);
  if (!pending) return false;
  if (!linePendingFollowUpKindForContext(text, { status: pending.status, title: pendingTitle(pending) })) return false;

  if (isPendingReferentQuestion(text)) {
    await sendConfirmation(client, item, actor, `「${pendingTitle(pending)}」の件です。${pendingStateLabel(pending.status)}です。`);
    return true;
  }

  if (isAssistantAddressCorrection(text)) {
    if (pending.status !== "draft") {
      await sendConfirmation(
        client,
        item,
        actor,
        `了解。私への質問ですね。ただ「${pendingTitle(pending)}」は${pendingStateLabel(pending.status)}なので、必要なら新しく聞いてください。`,
      );
      return true;
    }

    const candidates = [
      pending.normalized_payload.raw_text,
      pending.normalized_payload.source_text,
      pending.normalized_payload.title,
    ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    const inferred = candidates
      .map((value) => readOnlyLineIntent(value))
      .find((value): value is "today" | "tomorrow" | "week" =>
        value === "today" || value === "tomorrow" || value === "week"
      );

    const { error } = await client.rpc("server_tx_cancel_pending_action", {
      p_actor_id: actor.user_id,
      p_pending_action_id: pending.id,
    });
    if (error) {
      console.warn("process-line-inbox: assistant-address correction cancel failed", error.message);
      await sendConfirmation(client, item, actor, "前の下書きの取り消し結果を確認できませんでした。元の確認カードから最新の状態を確かめてください。", menuQuickReplies());
      return true;
    }

    if (inferred) {
      await sendLineSchedule(
        client,
        item,
        actor,
        inferred,
        "了解。パートナーへのお願いではなく、私への質問ですね。",
      );
    } else {
      await sendConfirmation(
        client,
        item,
        actor,
        "了解。パートナーへのお願いではなく、私への質問ですね。知りたいことをそのまま聞いてください。",
        menuQuickReplies(),
      );
    }
    return true;
  }

  if (pending.status !== "draft") {
    if (pending.status === "succeeded") {
      await openSavedTaskCorrection(mustCompleteContext(client, item, actor), pending.id);
    } else {
      await sendConfirmation(client, item, actor, `「${pendingTitle(pending)}」は${pendingStateLabel(pending.status)}です。処理中の内容や期限切れの確認カードから変更することはできません。最新の状態を確認してください。`, menuQuickReplies());
    }
    return true;
  }

  if (pending.action_type === "line_multi_intent_review") {
    const candidates = Array.isArray(pending.normalized_payload.candidates)
      ? pending.normalized_payload.candidates.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && (row as Record<string, unknown>).status === "draft")
      : [];
    if (linePendingFollowUpKind(text) === "cancel") {
      const matched = candidates.filter((candidate) => {
        const title = typeof candidate.title === "string" ? candidate.title : "";
        return title.length > 0 && text.includes(title);
      });
      if (matched.length === 1) {
        await cancelMultiIntentCandidate(client, item, actor, pending.id, String(matched[0].candidate_id));
        return true;
      }
      await sendConfirmation(client, item, actor, "どの内容を取り消すかだけ教えてください。ほかの候補は残します。");
      return true;
    }
    if (isPendingReferentQuestion(text)) {
      await sendConfirmation(client, item, actor, `確認待ちは${candidates.map((candidate) => `「${String(candidate.title)}」`).join("、")}です。`);
      return true;
    }
    await sendConfirmation(client, item, actor, "どの内容を直すかだけ添えてください。理解できている候補はそのまま残します。");
    return true;
  }

  if (linePendingFollowUpKind(text) === "cancel") {
    const { error } = await client.rpc("server_tx_cancel_pending_action", {
      p_actor_id: actor.user_id,
      p_pending_action_id: pending.id,
    });
    if (!error) {
      await sendConfirmation(client, item, actor, `「${pendingTitle(pending)}」を取り消しました。`);
      return true;
    }
    await sendConfirmation(client, item, actor, "下書きの取り消し結果を確認できませんでした。元の確認カードから最新の状態を確かめてください。", menuQuickReplies());
    return true;
  }

  const role = correctionRole(text);
  const sourceDate = groundLineSourceDate(text, null, lineEventClock(item));
  if (sourceDate.kind === "ambiguous") {
    await sendConfirmation(client, item, actor, "変更する日付を一つに特定できませんでした。元の下書きは変更していません。日付を確認してもう一度送ってください。");
    return true;
  }
  const date = sourceDate.date;
  const time = correctionTime(text);
  const replacementTitle = lineConversationalReplacementTitle(text);
  if (!role && !date && time === undefined && !replacementTitle) return false;

  if (pending.action_type === "assignment_change_request") {
    const payload: Record<string, unknown> = { ...pending.normalized_payload, line_edit_mode: false };
    if (time !== undefined) {
      await sendConfirmation(client, item, actor, "担当変更の時刻は元の予定に連動しています。時刻だけは変更せず、元の下書きを残しました。");
      return true;
    }

    if (role) {
      const recipient = role === "self" ? actor.user_id : await householdUserForRole(client, actor.household_id, role);
      if (!recipient) {
        await sendConfirmation(client, item, actor, "お願いする家族が見つかりません。元の下書きは変更していません。");
        return true;
      }
      if (recipient === actor.user_id) {
        const { error } = await client.rpc("server_tx_cancel_pending_action", {
          p_actor_id: actor.user_id,
          p_pending_action_id: pending.id,
        });
        if (error) {
          await sendConfirmation(client, item, actor, "担当変更のお願いの取り消し結果を確認できませんでした。元の確認カードから最新の状態を確かめてください。", menuQuickReplies());
          return true;
        }
        await sendConfirmation(client, item, actor, "担当を自分のままにする内容なので、この担当変更のお願いは取り消しました。");
        return true;
      }
      payload.recipient_user_id = recipient;
      payload.target_label = role === "papa" ? "パパ" : "ママ";
    }

    if (replacementTitle || date) {
      const code = replacementTitle ? transportAssignmentCorrectionCode(replacementTitle) : null;
      if (replacementTitle && !code) {
        await sendConfirmation(client, item, actor, "担当変更の対象を特定できませんでした。「送り」か「お迎え」のように対象だけ教えてください。元の下書きは変更していません。");
        return true;
      }
      let definitionId: string | null = null;
      if (code) {
        const { data } = await client.from("task_definitions").select("id").eq("household_id", actor.household_id).eq("code", code).maybeSingle();
        definitionId = typeof data?.id === "string" ? data.id : null;
      } else if (typeof payload.task_id === "string") {
        const { data } = await client.from("task_instances").select("task_definition_id").eq("household_id", actor.household_id).eq("id", payload.task_id).maybeSingle();
        definitionId = typeof data?.task_definition_id === "string" ? data.task_definition_id : null;
      }
      const targetDate = date ?? (typeof payload.scheduled_date === "string" ? payload.scheduled_date : null);
      if (!definitionId || !targetDate) {
        await sendConfirmation(client, item, actor, "変更後の担当予定を特定できませんでした。元の下書きは変更していません。");
        return true;
      }
      const { data: targetTask } = await client.from("task_instances")
        .select("id,title,due_at,scheduled_date")
        .eq("household_id", actor.household_id)
        .eq("task_definition_id", definitionId)
        .eq("scheduled_date", targetDate)
        .eq("planned_assignee_id", actor.user_id)
        .in("status", ["todo", "in_progress"])
        .maybeSingle();
      if (!targetTask) {
        await sendConfirmation(client, item, actor, "その日・内容に一致する変更可能な担当予定が見つかりません。元の下書きは変更していません。");
        return true;
      }
      const oldTitle = typeof payload.title === "string" ? payload.title : "";
      payload.task_id = targetTask.id;
      payload.title = targetTask.title;
      payload.due_at = targetTask.due_at;
      payload.scheduled_date = targetTask.scheduled_date;
      if (typeof payload.shared_message === "string" && oldTitle) {
        payload.shared_message = payload.shared_message.replaceAll(oldTitle, String(targetTask.title));
      }
    }

    const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, payload, pending.revision, lineEventClock(item).getTime());
    if (!updated) {
      await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。新しい作業やお願いは作成していません。");
      return true;
    }
    await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
    return true;
  }

  const payload: Record<string, unknown> = { ...pending.normalized_payload, line_edit_mode: false };
  if (date) payload.scheduled_date = date;
  if (time !== undefined) {
    payload.due_local_time = time;
    payload.daypart = time === null ? null : (payload.daypart ?? null);
  }
  if (replacementTitle) {
    payload.title = replacementTitle;
    if (pending.action_type === "request_create") {
      payload.shared_message = `${replacementTitle}をお願いできますか？`;
    }
  }
  if (role) {
    const assignee = role === "self" ? actor.user_id : await householdUserForRole(client, actor.household_id, role);
    if (!assignee) {
      await sendConfirmation(client, item, actor, "担当にする家族が見つかりません。誰にするかだけ教えてください。");
      return true;
    }
    if (pending.action_type === "request_create") payload.recipient_user_id = assignee;
    else payload.planned_assignee_user_id = assignee;
    payload.target_label = role === "papa" ? "パパ" : role === "mama" ? "ママ" : "自分";
  }
  const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, payload, pending.revision, lineEventClock(item).getTime());
  if (!updated) {
    await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。新しい作業やお願いは作成していません。");
    return true;
  }
  await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
  return true;
}

async function buildMultiIntentPendingCandidates(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
): Promise<LineMultiIntentPendingCandidate[]> {
  // Whole-utterance AI decomposition is the normal semantic path.
  // The shared helper alone owns deterministic availability fallback.
  const interpreted = await decomposeLineConversationCandidates(text);
  const identified = await Promise.all(interpreted.map(async (candidate) => ({
    ...candidate,
    operationId: candidate.operationId ?? await deterministicOperationId(
      "line-candidate", item.provider_event_id, candidate.candidateId,
    ),
  })));
  const candidates = await Promise.all(identified.map((candidate) =>
    attachCanonicalConciergeDuplicate(client, actor.household_id, candidate)
  ));
  const partner = await partnerUserId(client, actor);
  return Promise.all(candidates.map(async (candidate) => {
    const intent = candidate.intent;
    const resolvedAction = await resolveHouseholdCandidate(client, {
      candidate,
      actorId: actor.user_id,
      householdId: actor.household_id,
    });
    const base = {
      candidate_id: candidate.candidateId,
      operation_id: candidate.operationId ?? await deterministicOperationId(
      "line-candidate", item.provider_event_id, candidate.candidateId,
    ),
    kind: candidate.kind,
      title: candidate.title,
      source_text: candidate.sourceText,
      source_span: candidate.sourceSpan,
      confidence: candidate.confidence,
      ambiguous_fields: [...candidate.ambiguousFields],
      duplicate_match: candidate.duplicateMatch,
      duplicate_decision: null,
      status: "draft" as const,
      missing_fields: [...candidate.missingFields],
    };
    if (candidate.kind === "share") {
      return { ...base, action_type: "handover_create" as const, payload: { shared_text: candidate.title, period: "today", categories: ["general"] } };
    }
    if (candidate.kind === "actual") {
      // A "done" report inside a longer message. A bare report is matched to
      // today's open tasks before we get here (lineCompletionReport.ts); this
      // one did not match a task, so it is kept as a shared note the partner
      // can read. It used to become an actual_record draft with an unfillable
      // "実績にする作業" field: a review card with no way to confirm it.
      return {
        ...base,
        kind: "share" as const,
        action_type: "handover_create" as const,
        payload: { shared_text: candidate.sourceText || candidate.title, period: "today", categories: ["general"] },
      };
    }
    if (candidate.kind === "shopping") {
      return {
        ...base,
        action_type: "shopping_item_add" as const,
        payload: {
          title: candidate.title,
          purchase_method: /amazon|アマゾン/i.test(candidate.sourceText) ? "amazon" : "store",
          assignee_user_id: intent?.targetRole ? await householdUserForRole(client, actor.household_id, intent.targetRole) : null,
          scheduled_date: intent?.scheduledDate ?? jstIsoDateOffset(0),
          due_local_time: intent?.dueLocalTime ?? null,
        },
      };
    }
    if (candidate.kind === "request") {
      if (resolvedAction?.type === "assignment_change_request") {
        return {
          ...base,
          action_type: "assignment_change_request" as const,
          missing_fields: base.missing_fields.filter((field) => field !== "assignee"),
          payload: {
            task_id: resolvedAction.taskId,
            expected_task_revision: resolvedAction.taskRevision,
            recipient_user_id: resolvedAction.recipientUserId,
            shared_message: intent?.sharedMessage ?? rewritePickupRequest(candidate.sourceText),
            scope: resolvedAction.scope,
            title: candidate.title,
            due_at: resolvedAction.dueAt,
            scheduled_date: resolvedAction.scheduledDate,
          },
        };
      }
      if (resolvedAction?.type === "needs_clarification") {
        return {
          ...base,
          action_type: "assignment_change_request" as const,
          missing_fields: [...new Set([...base.missing_fields, resolvedAction.field])],
          payload: {
            title: candidate.title,
            shared_message: intent?.sharedMessage ?? rewritePickupRequest(candidate.sourceText),
            scheduled_date: intent?.scheduledDate ?? jstIsoDateOffset(0),
          },
        };
      }
      const explicitRecipient = intent?.targetRole
        ? await householdUserForRole(client, actor.household_id, intent.targetRole)
        : null;
      const recipient = explicitRecipient ?? partner;
      return {
        ...base,
        action_type: "request_create" as const,
        missing_fields: recipient ? base.missing_fields : [...base.missing_fields, "お願いする相手"],
        payload: {
          title: candidate.title,
          shared_message: intent?.sharedMessage ?? `${candidate.title}をお願いできますか？`,
          recipient_user_id: recipient,
          scheduled_date: intent?.scheduledDate ?? jstIsoDateOffset(0),
          due_local_time: intent?.dueLocalTime ?? null,
        },
      };
    }
    const taskTitle = intent?.context && !candidate.title.includes(intent.context)
      ? `${candidate.title}（${intent.context}）`
      : candidate.title;
    const titleTooLong = taskTitle.length > 80;
    return {
      ...base,
      action_type: "task_create_once" as const,
      missing_fields: titleTooLong ? [...new Set([...base.missing_fields, "タイトルを短くしてください"])] : base.missing_fields,
      payload: {
        title: titleTooLong ? candidate.title : taskTitle,
        category: "todo",
        scheduled_date: intent?.scheduledDate ?? jstIsoDateOffset(0),
        due_local_time: intent?.dueLocalTime ?? null,
        planned_assignee_user_id: intent?.targetRole ? await householdUserForRole(client, actor.household_id, intent.targetRole) : actor.user_id,
        daypart: intent?.daypart ?? null,
        routine_phase: intent?.daypart === 'night' ? 'evening' : intent?.daypart === 'noon' ? 'anytime' : intent?.daypart ?? 'anytime',
        calendar_visibility: intent?.calendarVisibility ?? "hidden",
        subtasks: intent?.subtasks ?? [],
        context: intent?.context ?? null,
      },
    };
  }));
}

/**
 * Plain shopping skips the confirm tap: confirm now (the worker kicked after this inbox
 * run adds it within seconds) and reply with a 取り消す button. False = show the preview.
 */
async function tryQuickShoppingAdd(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
  titles: string[],
): Promise<boolean> {
  const { error } = await client.rpc("server_tx_confirm_pending_action", {
    p_actor_id: actor.user_id,
    p_pending_action_id: pendingActionId,
  });
  if (error) {
    console.error("process-line-inbox: quick shopping confirm failed; showing preview", error.message);
    return false;
  }
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: `買い物リストに追加しました: ${titles.join("、")}`,
    message: buildQuickShoppingAddedMessage(pendingActionId, titles),
    dedupKey: `line-quick-shopping:${item.provider_event_id}`,
  });
  return true;
}

async function tryCreateMultiIntentReview(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
  candidates: LineMultiIntentPendingCandidate[],
): Promise<boolean> {
  if (candidates.length === 0) return false;
  // Bind model-produced candidate source fields to the actual user message.
  candidates = candidates.map((candidate) => {
    const source = candidate.source_text && text.includes(candidate.source_text)
      ? candidate.source_text : text;
    return { ...candidate, source_text: source, payload: { ...candidate.payload, raw_text: source } };
  });
  if (await refuseGenericTransportDraft(client, item, actor, { candidates }, "line_multi_intent_review")) return true;
  for (const candidate of candidates) {
    if (candidate.status === "cancelled" || !["request_create", "task_create_once"].includes(candidate.action_type)) continue;
    const date = groundLineSourceDate(candidate.source_text,
      typeof candidate.payload.scheduled_date === "string" ? candidate.payload.scheduled_date : null,
      lineEventClock(item));
    if (date.kind === "ambiguous") {
      await sendConfirmation(client, item, actor, "候補の日付を一つに特定できないため、まだ登録していません。登録する日付を確認してください。");
      return true;
    }
    if (date.kind === "grounded") candidate.payload.scheduled_date = date.date;
  }
  const operationId = await deterministicOperationId("line-text", item.provider_event_id);
  const { data, error } = await client.rpc("server_tx_create_pending_action", {
    p_actor_id: actor.user_id,
    p_household_id: actor.household_id,
    p_operation_id: operationId,
    p_source: "line",
    p_action_type: "line_multi_intent_review",
    p_normalized_payload: { raw_text: text, candidates },
    p_ttl_minutes: PENDING_ACTION_TTL_MINUTES,
  });
  if (error || !data?.pending_action_id) {
    console.error("process-line-inbox: create multi intent review failed", error?.message);
    return true;
  }
  if (isQuickShoppingInput(candidates) && await tryQuickShoppingAdd(
    client, item, actor, String(data.pending_action_id),
    candidates.filter((candidate) => candidate.status !== "cancelled").map((candidate) => candidate.title),
  )) return true;
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: "読み取った内容を確認してください。",
    message: buildMultiIntentPreviewFlex({
      pendingActionId: String(data.pending_action_id),
      candidates: candidates.map((candidate) => ({
        candidateId: candidate.candidate_id,
        kind: candidate.kind,
        title: candidate.title,
        missingFields: candidate.missing_fields,
        scheduleLabel: scheduleLabel(candidate.payload),
      duplicateMatch: Boolean(candidate.duplicate_match),
      duplicateDecision: candidate.duplicate_decision === "existing" || candidate.duplicate_decision === "update" || candidate.duplicate_decision === "separate" ? candidate.duplicate_decision : null,
      })),
    }),
    dedupKey: `line-multi-intent-preview:${item.provider_event_id}`,
  });
  return true;
}

async function cancelMultiIntentCandidate(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
  candidateId: string,
): Promise<void> {
  const pending = await getEditablePending(client, actor, pendingActionId);
  if (!pending || pending.action_type !== "line_multi_intent_review") {
    await sendConfirmation(client, item, actor, "この候補はすでに更新されています。最新の内容を確認してください。");
    return;
  }
  const rows = Array.isArray(pending.normalized_payload.candidates) ? pending.normalized_payload.candidates : [];
  let found = false;
  const candidates = rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const candidate = row as Record<string, unknown>;
    if (candidate.candidate_id !== candidateId) return candidate;
    found = true;
    return { ...candidate, status: "cancelled" };
  });
  if (!found) {
    await sendConfirmation(client, item, actor, "その候補はすでに取り消されています。最新の内容を確認してください。");
    return;
  }
  const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, {
    ...pending.normalized_payload,
    candidates,
  }, pending.revision, lineEventClock(item).getTime());
  if (!updated) return;
  const active = candidates.filter((row): row is Record<string, unknown> =>
    Boolean(row) && typeof row === "object" && (row as Record<string, unknown>).status === "draft"
  );
  if (active.length === 0) {
    await client.rpc("server_tx_cancel_pending_action", { p_actor_id: actor.user_id, p_pending_action_id: updated.id });
    await sendConfirmation(client, item, actor, "すべての候補を取り消しました。");
    return;
  }
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: "残した内容を確認してください。",
    message: buildMultiIntentPreviewFlex({
      pendingActionId: updated.id,
      candidates: active.map((candidate) => ({
        candidateId: String(candidate.candidate_id), kind: String(candidate.kind), title: String(candidate.title),
        scheduleLabel: scheduleLabel(candidate.payload as Record<string, unknown>),
        missingFields: Array.isArray(candidate.missing_fields) ? candidate.missing_fields.filter((field): field is string => typeof field === "string") : [],
      duplicateMatch: Boolean(candidate.duplicate_match),
      duplicateDecision: candidate.duplicate_decision === "existing" || candidate.duplicate_decision === "update" || candidate.duplicate_decision === "separate" ? candidate.duplicate_decision : null,
      })),
    }),
    dedupKey: `line-multi-intent-cancel:${item.provider_event_id}:${candidateId}`,
  });
}

async function resolveMultiIntentDuplicate(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
  candidateId: string,
  decision: "existing" | "update" | "separate",
): Promise<void> {
  const pending = await getEditablePending(client, actor, pendingActionId);
  if (!pending || pending.action_type !== "line_multi_intent_review") {
    await sendConfirmation(client, item, actor, "この候補はすでに更新されています。最新の内容を確認してください。");
    return;
  }
  const rows = Array.isArray(pending.normalized_payload.candidates) ? pending.normalized_payload.candidates : [];
  let found = false;
  const candidates = rows.map((row) => {
    if (!row || typeof row !== "object") return row;
    const candidate = row as Record<string, unknown>;
    if (candidate.candidate_id !== candidateId) return candidate;
    if (!candidate.duplicate_match || typeof candidate.duplicate_match !== "object") return candidate;
    found = true;
    return { ...candidate, duplicate_decision: decision };
  });
  if (!found) {
    await sendConfirmation(client, item, actor, "この候補には重複の選択は必要ありません。最新の内容を確認してください。");
    return;
  }
  const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, {
    ...pending.normalized_payload, candidates,
  }, pending.revision, lineEventClock(item).getTime());
  if (!updated) return;
  const active = candidates.filter((row): row is Record<string, unknown> =>
    Boolean(row) && typeof row === "object" && (row as Record<string, unknown>).status === "draft"
  );
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: "重複候補の扱いを更新しました。",
    message: buildMultiIntentPreviewFlex({
      pendingActionId: updated.id,
      candidates: active.map((candidate) => ({
        candidateId: String(candidate.candidate_id), kind: String(candidate.kind), title: String(candidate.title),
        missingFields: Array.isArray(candidate.missing_fields) ? candidate.missing_fields.filter((field): field is string => typeof field === "string") : [],
        scheduleLabel: scheduleLabel(candidate.payload as Record<string, unknown>),
        duplicateMatch: Boolean(candidate.duplicate_match),
        duplicateDecision: candidate.duplicate_decision === "existing" || candidate.duplicate_decision === "update" || candidate.duplicate_decision === "separate" ? candidate.duplicate_decision : null,
      })),
    }),
    dedupKey: `line-multi-intent-duplicate:${item.provider_event_id}:${candidateId}:${decision}`,
  });
}

function correctionRole(text: string): "papa" | "mama" | "self" | null {
  const value = normalizeHiraganaMamaRole(text);
  const contrast = value.match(
    /(?:自分|パパ|ぱぱ|父|お父さん|ママ|母|お母さん|嫁さん|奥さん|妻)\s*(?:じゃなくて|ではなくて|ではなく|じゃなく|の代わりに)\s*(自分|パパ|ぱぱ|父|お父さん|ママ|母|お母さん|嫁さん|奥さん|妻)/,
  );
  if (contrast) {
    if (contrast[1] === "自分") return "self";
    return /^(?:パパ|ぱぱ|父|お父さん)$/.test(contrast[1]) ? "papa" : "mama";
  }
  if (/(?:自分|自分に|自分へ)/.test(value)) return "self";
  if (/(?:パパ|ぱぱ|父|お父さん)/.test(value)) return "papa";
  if (/(?:ママ|母|お母さん|嫁さん|奥さん|妻)/.test(value)) return "mama";
  return null;
}

function correctionTime(text: string): string | null | undefined {
  if (/時刻なし|時間なし/.test(text)) return null;
  const explicit = text.match(/(?:午前|午後)?\s*(\d{1,2})時(?:\s*(\d{1,2})分?)?/);
  if (explicit) {
    let hour = Number(explicit[1]);
    const minute = Number(explicit[2] ?? "0");
    if (/午後/.test(text) && hour < 12) hour += 12;
    if (hour <= 23 && minute <= 59) return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }
  if (/朝/.test(text)) return "08:00";
  if (/夕方/.test(text)) return "18:00";
  if (/夜/.test(text)) return "20:00";
  return undefined;
}

function correctionTitle(text: string): string | null {
  const match = text.trim().match(/^(?:タイトル|件名)\s*(?:は|を|:|：)\s*(.{1,80}?)(?:に変更|にして)?[。！!]?$/u);
  if (!match) return null;
  const title = match[1].replace(/\s+/g, " ").trim();
  return title.length > 0 && title.length <= 80 ? title : null;
}

async function updateEditablePending(
  client: SupabaseClient,
  actor: LineActor,
  pendingActionId: string,
  actionType: string,
  payload: Record<string, unknown>,
  expectedRevision: number | undefined,
  eventTimestamp: number,
): Promise<EditablePendingAction | null> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision! < 0) return null;
  const { data, error } = await client.rpc("server_tx_update_pending_action", {
    p_actor_id: actor.user_id,
    p_pending_action_id: pendingActionId,
    p_action_type: actionType,
    p_normalized_payload: payload,
    p_expected_revision: expectedRevision,
    p_line_event_timestamp: eventTimestamp,
  });
  if (error) {
    console.error("process-line-inbox: update_pending failed", error.message);
    return null;
  }
  return data as EditablePendingAction;
}

async function sendMissingRoleRecovery(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
  role: "papa" | "mama",
): Promise<void> {
  const partner = await partnerUserId(client, actor);
  await sendConfirmation(client, item, actor, missingRoleRecoveryText(role, Boolean(partner)), partner ? editQuickReplies(pendingActionId) : missingRoleQuickReplies(pendingActionId));
}

async function sendPartnerInviteLink(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
): Promise<void> {
  if (await partnerUserId(client, actor)) {
    await sendConfirmation(client, item, actor, "すでにパートナーは参加しています。もう一度「担当はママ」または「担当はパパ」と送ってください。");
    return;
  }
  const operationId = await deterministicOperationId("line-partner-invite", actor.user_id, pendingActionId);
  const { data, error } = await client.rpc("server_tx_create_household_invite", {
    p_actor_id: actor.user_id,
    p_operation_id: operationId,
  });
  if (error || !data || typeof (data as { raw_token?: unknown }).raw_token !== "string") {
    await sendConfirmation(client, item, actor, "この下書き用の招待リンクはすでに発行済みです。上の招待リンクをパートナーへ共有してください。下書きはそのまま残っています。");
    return;
  }
  const base = (Deno.env.get("APP_BASE_URL") ?? "").replace(/\/$/, "");
  const url = base ? `${base}/join?token=${encodeURIComponent((data as { raw_token: string }).raw_token)}` : null;
  await sendConfirmation(client, item, actor, url
    ? `ママを招待するリンクです（24時間有効）。パートナーに共有してください。参加後、この下書きで「担当はママ」と送れば変更できます。\n${url}`
    : "招待リンクを作れませんでした。PWAの「設定 ＞ 家族」から招待してください。下書きはそのまま残っています。");
}

async function tryApplyLineTextEdit(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  text: string,
): Promise<boolean> {
  const pending = await getLineTextEditPending(client, actor);
  if (!pending) return false;

  if (pending.action_type === "assignment_change_request") {
    const wording = text.match(/^(?:文面|メッセージ)\s*[:：]\s*(.{1,500})$/u);
    if (wording) {
      const payload = { ...pending.normalized_payload, shared_message: wording[1].trim(), line_edit_mode: false };
      const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, payload, pending.revision, lineEventClock(item).getTime());
      if (!updated) {
        await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。");
        return true;
      }
      await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
      return true;
    }
    if (await tryHandlePendingReferent(client, item, actor, text, pending)) return true;
    await sendConfirmation(client, item, actor, "変更したい日付・担当・対象（送り／お迎え）、または「文面: …」を送ってください。時刻は元の予定を使います。", [
      { type: "postback", label: "確認に戻る", data: `action=preview_pending&pending_action_id=${pending.id}`, displayText: "確認に戻る" },
    ]);
    return true;
  }

  if (pending.normalized_payload.clarification_stage === "title") {
    const value = text.normalize("NFKC").replace(/\s+/g, " ").trim().replace(/[。！!]+$/u, "");
    if (!value || value.length > 80 || lineCreationStarterKind(value) || readOnlyLineIntent(value)) {
      await sendConfirmation(client, item, actor, "追加する内容を短く教えてください。例「皮膚科の準備」「ゴミ出し」「牛乳」");
      return true;
    }
    const inferredCandidates = await decomposeLineConversationCandidates(text);
    const inferred = inferredCandidates.length === 1 ? inferredCandidates[0].intent : null;
    const payload = { ...pending.normalized_payload };
    payload.title = inferred?.title ?? value;
    if (inferred) {
      payload.scheduled_date = inferred.scheduledDate;
      payload.due_local_time = inferred.dueLocalTime ?? daypartToLocalTime(inferred.daypart);
      payload.daypart = inferred.daypart;
      payload.context = inferred.context;
      payload.subtasks = inferred.subtasks;
    }
    if (pending.action_type === "request_create") payload.shared_message = `${String(payload.title)}をお願いできますか？`;
    delete payload.clarification_stage;
    delete payload.line_edit_mode;
    const updated = await updateEditablePending(client, actor, pending.id, pending.action_type, payload, pending.revision, lineEventClock(item).getTime());
    if (!updated) {
      await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。新しい作業やお願いは作成していません。");
      return true;
    }
    await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
    return true;
  }

  const role = correctionRole(text);
  const sourceDate = groundLineSourceDate(text, null, lineEventClock(item));
  if (sourceDate.kind === "ambiguous") {
    await sendConfirmation(client, item, actor, "変更する日付を一つに特定できませんでした。元の下書きは変更していません。日付を確認してもう一度送ってください。");
    return true;
  }
  const date = sourceDate.date;
  const time = correctionTime(text);
  const title = correctionTitle(text);
  if (!role && !date && time === undefined && !title) {
    await sendConfirmation(client, item, actor, "修正したい内容をそのまま送ってください。例:「ママじゃなくてパパ」「明日10時に変更」「時刻なし」。元の下書きはまだ変更していません。", editQuickReplies(pending.id));
    return true;
  }
  let actionType = pending.action_type;
  const payload = { ...pending.normalized_payload };
  delete payload.line_edit_mode;
  if (title) payload.title = title;
  if (date) payload.scheduled_date = date;
  if (time !== undefined) {
    payload.due_local_time = time;
    payload.daypart = time === null ? null : (payload.daypart ?? null);
  }
  if (role) {
    const selected = role === "self" ? actor.user_id : await householdUserForRole(client, actor.household_id, role);
    if (!selected) {
      if (role === "papa" || role === "mama") await sendMissingRoleRecovery(client, item, actor, pending.id, role);
      return true;
    }
    const label = role === "papa" ? "パパ" : role === "mama" ? "ママ" : "自分";
    payload.target_label = label;
    if (actionType === "shopping_item_add") payload.assignee_user_id = selected;
    else if (actionType === "request_create" && selected !== actor.user_id) {
      payload.recipient_user_id = selected;
      delete payload.planned_assignee_user_id;
    } else {
      actionType = "task_create_once";
      payload.planned_assignee_user_id = selected;
      delete payload.recipient_user_id;
    }
  }
  const updated = await updateEditablePending(client, actor, pending.id, actionType, payload, pending.revision, lineEventClock(item).getTime());
  if (!updated) {
    await sendConfirmation(client, item, actor, "修正を保存できませんでした。元の確認カードからもう一度お試しください。");
    return true;
  }
  await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
  return true;
}

function targetLabel(payload: Record<string, unknown>, actor: LineActor): string {
  if (payload.target_label === "パパ" || payload.target_label === "ママ") return String(payload.target_label);
  if (payload.recipient_user_id) return "パートナー";
  if (payload.planned_assignee_user_id === actor.user_id) return "自分";
  if (payload.assignee_user_id === actor.user_id) return "自分";
  return "自分";
}

function scheduleLabel(payload: Record<string, unknown>): string {
  const date = typeof payload.scheduled_date === "string" ? payload.scheduled_date : "";
  const daypart = typeof payload.daypart === "string" ? payload.daypart : null;
  const localTime = typeof payload.due_local_time === "string" ? payload.due_local_time : null;
  const dateLabel = date ? formatScheduleDate(date) : "今日";
  const partLabel = daypart ? daypartLabel(daypart as "morning" | "noon" | "evening" | "night") : null;
  // "朝（08:00）": the time stored for 朝 is the usual one, so the card says which it came from.
  const part = localTime && partLabel && localTime === daypartToLocalTime(daypart as "morning" | "noon" | "evening" | "night")
    ? `${partLabel}（${localTime}）`
    : localTime ?? (partLabel && typeof payload.context === 'string' && payload.context.includes('内容から推定') ? `${partLabel}（推定・時刻未定）` : partLabel) ?? "時刻なし";
  return `${dateLabel} ${part}`;
}

function previewDetailLines(payload: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (typeof payload.context === "string" && payload.context.trim()) lines.push(`予定: ${payload.context.trim()}`);
  if (Array.isArray(payload.subtasks) && payload.subtasks.length > 0) {
    const subtasks = payload.subtasks.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 5).map((item) => `・${item.trim()}`);
    if (subtasks.length > 0) lines.push("準備: " + subtasks.join(" "));
  }
  return lines;
}

async function sendPendingActionPreview(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pendingActionId: string,
  actionType: string,
  payload: Record<string, unknown>,
): Promise<void> {
  if (actionType === "assignment_change_request") {
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "この内容で送りますか？",
      message: buildAssignmentSenderPreviewFlex({
        pendingActionId,
        title: String(payload.title ?? "担当変更"),
        message: String(payload.shared_message ?? "担当をお願いできますか？"),
        scheduleLabel: payload.due_at ? new Intl.DateTimeFormat("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(String(payload.due_at))) : String(payload.scheduled_date ?? ""),
        scope: payload.scope === "this_week" ? "this_week" : "once",
      }),
      dedupKey: `line-pending-preview:${item.provider_event_id}`,
    });
    return;
  }
  const kindLabel = actionType === "request_create" ? "お願い" : actionType === "shopping_item_add" ? "買い物" : payload.explicit_kind === "event" || payload.calendar_visibility === "special" ? "予定" : "タスク";
  const confirmLabel = actionType === "request_create" ? "この内容で送る" : "この内容で登録";
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: `確認: ${String(payload.title ?? "")}`,
    message: buildPendingActionPreviewFlex({
      pendingActionId,
      kindLabel,
      title: String(payload.title ?? "予定"),
      scheduleLabel: scheduleLabel(payload),
      targetLabel: actionType === "shopping_item_add" ? "買い物リスト" : targetLabel(payload, actor),
      detailLines: previewDetailLines(payload),
      confirmLabel,
      sourceLabel: payload.parse_source === "gemini" ? "AIが内容を推定しました。登録前に確認してください。" : undefined,
    }),
    dedupKey: `line-pending-preview:${item.provider_event_id}`,
  });
}

function editQuickReplies(pendingActionId: string): LineQuickReplyAction[] {
  const pb = (label: string, field: string, value: string): LineQuickReplyAction => ({
    type: "postback",
    label,
    data: `action=update_pending&pending_action_id=${pendingActionId}&field=${field}&value=${value}`,
    displayText: label,
  });
  return [
    pb("今日", "date", "today"), pb("明日", "date", "tomorrow"), pb("朝", "time", "morning"), pb("夜", "time", "night"), pb("時刻なし", "time", "none"),
    pb("自分", "assignee", "self"), pb("パパ", "assignee", "papa"), pb("ママ", "assignee", "mama"),
    pb("予定", "kind", "event"), pb("タスク", "kind", "task"), pb("お願い", "kind", "request"), pb("買い物", "kind", "shopping"),
    { type: "postback", label: "キャンセル", data: `action=cancel_pending&pending_action_id=${pendingActionId}`, displayText: "キャンセル" },
  ];
}

async function beginClarificationForKind(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  pending: EditablePendingAction,
  kind: LineCreationKind,
): Promise<void> {
  let actionType = "task_create_once";
  const payload: Record<string, unknown> = {
    ...pending.normalized_payload,
    clarification_kind: kind,
    clarification_stage: "title",
    line_edit_mode: true,
  };
  if (!payload.scheduled_date) payload.scheduled_date = jstIsoDateOffset(0);
  if (kind === "event") {
    payload.explicit_kind = "event";
    payload.calendar_visibility = "special";
    payload.planned_assignee_user_id = actor.user_id;
    payload.target_label = "自分";
  } else if (kind === "task") {
    payload.calendar_visibility = payload.calendar_visibility ?? "hidden";
    payload.planned_assignee_user_id = actor.user_id;
    payload.target_label = "自分";
  } else if (kind === "shopping") {
    actionType = "shopping_item_add";
    payload.purchase_method = "store";
    payload.target_label = "買い物リスト";
    delete payload.planned_assignee_user_id;
  } else {
    const partner = await partnerUserId(client, actor);
    if (!partner) {
      await sendConfirmation(client, item, actor, "お願いを送る相手がまだ参加していません。PWAの「設定 ＞ 家族」からパートナーを招待してください。");
      return;
    }
    actionType = "request_create";
    payload.recipient_user_id = partner;
    payload.target_label = "パートナー";
    delete payload.planned_assignee_user_id;
  }
  const updated = await updateEditablePending(client, actor, pending.id, actionType, payload, pending.revision, lineEventClock(item).getTime());
  if (!updated) return;
  await replyOrEnqueuePush(client, {
    replyToken: item.payload.replyToken,
    lineUserId: item.source_external_user_id,
    householdId: actor.household_id,
    recipientUserId: actor.user_id,
    text: "あと1つ教えてください。",
    message: buildMissingTitleFlex({ pendingActionId: updated.id, kind, scheduleLabel: scheduleLabel(payload) }),
    dedupKey: `line-clarify-title:${item.provider_event_id}`,
  });
}

function completionContext(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
): CompletionContext {
  return {
    client,
    actorId: actor.user_id,
    householdId: actor.household_id,
    eventId: item.provider_event_id,
    today: jstIsoDateOffset(0),
    operationId: deterministicOperationId,
    reply: (text, quickReplies) => sendConfirmation(client, item, actor, text, quickReplies),
  };
}

function mustCompleteContext(client: SupabaseClient, item: WebhookInboxItem, actor: LineActor) {
  return {
    client, actorId: actor.user_id, householdId: actor.household_id, eventId: item.provider_event_id,
    reply: (text: string, quickReplies?: LineQuickReplyAction[]) => sendConfirmation(client, item, actor, text, quickReplies),
  };
}

function lineEventClock(item: WebhookInboxItem): Date {
  const timestamp = item.payload.timestamp;
  return Number.isSafeInteger(timestamp) && (timestamp ?? 0) > 0 &&
      (timestamp ?? 0) <= Date.now() + 60_000
    ? new Date(timestamp!)
    : new Date();
}

async function refuseGenericTransportDraft(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  payload: Record<string, unknown>,
  actionType: string,
): Promise<boolean> {
  if (!detectTransportAssignmentPending(actionType, payload, lineEventClock(item))) return false;
  await sendConfirmation(client, item, actor,
    "送り・お迎えの担当変更を、新しい予定としては登録しません。日付と変更後の担当を確認したいので、「11/5のお迎えをパパに変更」のようにもう一度送ってください。担当はまだ変更していません。");
  return true;
}

async function handlePostback(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor | null,
): Promise<void> {
  const data = item.payload.postback?.data;
  if (!data || !actor) return;
  const fields = parsePostbackData(data);
  if (fields.action === "consult_assignment_change") {
    fields.action = "mc_request";
    fields.request_action = "consult";
  }
  if (fields.action === "mc_request_prompt_accept") fields.action = "prompt_accept_assignment_change";
  // datetimepicker sends its value separately; never let a query field replace
  // the action/resource IDs or impersonate the provider's selected datetime.
  delete fields.datetime;
  if (typeof item.payload.postback?.params?.datetime === "string") fields.datetime = item.payload.postback.params.datetime;
  if (fields.action === "assignment_consent") {
    const offerId = fields.offer_id ?? "";
    const answer = fields.answer ?? "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(offerId) ||
      !["agree", "change", "later"].includes(answer)) {
      await sendConfirmation(client, item, actor, "この相談を確認できませんでした。");
      return;
    }
    const { data, error } = answer === "agree"
      ? await client.rpc("server_tx_accept_assignment_consent_v1", { p_actor_id: actor.user_id, p_offer_id: offerId })
      : await client.rpc("server_tx_defer_assignment_consent_v1", { p_actor_id: actor.user_id, p_offer_id: offerId, p_action: answer });
    if (error || !data?.ok) {
      await sendConfirmation(client, item, actor, data?.stale ? "内容が変わったため、もう一度確認してください。" :
        "この相談を確認できませんでした。設定画面を確認してください。");
      return;
    }
    await sendConfirmation(client, item, actor, answer === "change" ? "相談を伝えました。" : "わかりました。");
    return;
  }
  if (fields.action === "line_bulk_later") {
    await sendConfirmation(client, item, actor, "わかりました。");
    return;
  }
  if (fields.action === "line_bulk_complete" || fields.action === "line_bulk_undo") {
    const batchId = fields.batch_id ?? "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(batchId)) {
      await sendConfirmation(client, item, actor, "この記録を確認できませんでした。今日の一覧を確認してください。");
      return;
    }
    const undo = fields.action === "line_bulk_undo";
    const { data, error } = await client.rpc(undo ? "server_tx_undo_line_bulk_v1" : "server_tx_complete_line_bulk_v1", {
      p_actor_id: actor.user_id, p_batch_id: batchId,
    });
    if (error || !data?.ok) {
      await sendConfirmation(client, item, actor, data?.already_undone ? "この記録は取り消し済みです。" :
        `${undo ? "元に戻せませんでした" : "記録できませんでした"}。今日の一覧を確認してください。`);
      return;
    }
    if (undo) {
      await sendConfirmation(client, item, actor, "元に戻しました。");
    } else {
      await sendConfirmation(client, item, actor, "記録しました。", [{
        type: "postback", label: "取り消す", displayText: "取り消す",
        data: new URLSearchParams({ action: "line_bulk_undo", batch_id: batchId }).toString(),
      }]);
    }
    return;
  }
  if (fields.action === "quiet_today") {
    if (fields.date !== jstIsoDateOffset(0)) {
      await sendConfirmation(client, item, actor, "この案内は日付が変わりました。今日は変更していません。");
      return;
    }
    const { error } = await client.rpc("server_tx_line_quiet_today_v1", {
      p_actor_id: actor.user_id, p_local_date: fields.date,
    });
    await sendConfirmation(client, item, actor, error
      ? "設定できませんでした。もう一度お試しください。"
      : "今日は朝の残りと夜のおうちノートをお休みします。送信準備中のものは届く場合があります。");
    return;
  }
  if (fields.action === "transport_consult") {
    const today = jstIsoDateOffset(0);
    if (fields.date !== today) {
      await sendConfirmation(client, item, actor, "この案内は日付が変わりました。今日の予定から相談してください。");
      return;
    }
    await sendConfirmation(client, item, actor, "どの送り迎えを相談しますか？\n確認してから、相手にお願いを送れます。", transportConsultChoices(today));
    return;
  }
  if (fields.action === "transport_consult_choose") {
    if (!validTransportConsultChoice(fields, jstIsoDateOffset(0))) {
      await sendConfirmation(client, item, actor, "この案内は日付が変わったか、対象を確認できませんでした。今日の予定から相談してください。");
      return;
    }
    const { data: definition, error: definitionError } = await client.from("task_definitions")
      .select("id").eq("household_id", actor.household_id).eq("code", fields.code).maybeSingle();
    const { data: partners, error: partnerError } = await client.from("household_members")
      .select("user_id").eq("household_id", actor.household_id).neq("user_id", actor.user_id).limit(2);
    const { data: actorRef, error: actorRefError } = await client.from("domain_actor_refs")
      .select("id").eq("household_id", actor.household_id).eq("actor_kind", "real_user")
      .eq("real_user_id", actor.user_id).is("test_context_id", null).maybeSingle();
    if (definitionError || !definition || partnerError || !Array.isArray(partners) || partners.length !== 1 || !partners[0].user_id || actorRefError || !actorRef?.id) {
      await sendConfirmation(client, item, actor, "送り迎えの予定か相談相手を確認できませんでした。担当は変わっていません。");
      return;
    }
    const { data: tasks, error: taskError } = await client.from("task_instances")
      .select("id,title,due_at,scheduled_date,revision,planned_assignee_id,planned_assignee_actor_ref_id")
      .eq("household_id", actor.household_id).eq("task_definition_id", definition.id)
      .eq("scheduled_date", fields.date).eq("planned_assignee_id", actor.user_id)
      .is("test_context_id", null).in("status", ["todo", "in_progress"]).limit(2);
    const task = Array.isArray(tasks) && tasks.length === 1 ? tasks[0] : null;
    if (taskError || !task || task.planned_assignee_id !== actor.user_id || task.planned_assignee_actor_ref_id !== actorRef.id ||
        task.scheduled_date !== fields.date || !Number.isSafeInteger(task.revision) || task.revision < 1) {
      await sendConfirmation(client, item, actor, "あなたが担当する未完了の送り迎えを確認できませんでした。担当は変わっていません。");
      return;
    }
    const payload = {
      task_id: task.id, recipient_user_id: partners[0].user_id,
      title: task.title, due_at: task.due_at, scheduled_date: task.scheduled_date,
      shared_message: `${fields.code === "dropoff" ? "送り" : "お迎え"}と、その日の当番を代わってもらえますか？`,
      scope: "once", expected_task_revision: task.revision,
    };
    const { data: pending, error: pendingError } = await client.rpc("server_tx_create_pending_action", {
      p_actor_id: actor.user_id, p_household_id: actor.household_id,
      p_operation_id: await deterministicOperationId("line-transport-consult", item.provider_event_id),
      p_source: "line", p_action_type: "assignment_change_request", p_normalized_payload: payload,
      p_ttl_minutes: PENDING_ACTION_TTL_MINUTES,
    });
    if (pendingError || !pending?.pending_action_id) {
      await sendConfirmation(client, item, actor, "お願いの確認を用意できませんでした。担当は変わっていません。");
      return;
    }
    await sendPendingActionPreview(client, item, actor, pending.pending_action_id, "assignment_change_request", payload);
    return;
  }
  if (fields.action === "send_thanks") {
    if (!["task", "request"].includes(fields.kind ?? "") || !fields.id) {
      await sendConfirmation(client, item, actor, "この「ありがとう」は確認できませんでした。");
      return;
    }
    const { error } = await client.rpc("server_tx_send_thanks", {
      p_actor_id: actor.user_id,
      p_operation_id: await deterministicOperationId("line-thanks", item.provider_event_id, fields.kind, fields.id),
      p_source_kind: fields.kind, p_source_id: fields.id, p_note: null,
    });
    await sendConfirmation(client, item, actor, error ? "この内容は更新されています。アプリで確認してください。" : "ありがとうを送りました。");
    return;
  }
  if (fields.action === "previous_day_keep") {
    await sendConfirmation(client, item, actor, "わかりました。");
    return;
  }
  if (fields.action === "previous_day_complete" || fields.action === "previous_day_undo") {
    const batchId = fields.batch_id ?? "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(batchId)) {
      await sendConfirmation(client, item, actor, "この案内は更新されています。記録は変えていません。アプリで確認してください。");
      return;
    }
    const undo = fields.action === "previous_day_undo";
    const { data, error } = await client.rpc(undo ? "server_tx_undo_previous_day_consent_v1" : "server_tx_complete_previous_day_consent_v1", {
      p_actor_id: actor.user_id, p_batch_id: batchId,
    });
    if (error || !data?.ok) {
      await sendConfirmation(client, item, actor, data?.already_undone ? "この記録は取り消し済みです。" :
        "内容が変わったため、記録を変更できませんでした。アプリで確認してください。");
      return;
    }
    if (undo) await sendConfirmation(client, item, actor, "元に戻しました。");
    else await sendConfirmation(client, item, actor, "記録しました。", [{
      type: "postback", label: "取り消す", displayText: "取り消す",
      data: new URLSearchParams({ action: "previous_day_undo", batch_id: batchId }).toString(),
    }]);
    return;
  }

  if (fields.action === "nursery_choose_child") {
    const pending = item.source_external_user_id
      ? await pendingChild(client, actor.user_id, item.source_external_user_id)
      : null;
    const child = pending?.contexts.find((context) => context.id === fields.context);
    if (!pending || pending.id !== fields.intake || String(pending.revision) !== fields.revision || !child) {
      await sendConfirmation(client, item, actor, "この写真の確認は更新されています。アプリから最新の内容を確認してください。");
    } else {
      await resolveChild(client, actor.user_id, pending, child,
        (message, actions) => sendConfirmation(client, item, actor, message, actions),
        Deno.env.get("APP_BASE_URL") ?? "");
    }
    return;
  }
  if (!fields.action?.startsWith("mc_request")) await clearLineRequestContext(mustCompleteContext(client, item, actor));

  if (await tryHandleSavedTaskCorrectionPostback(mustCompleteContext(client, item, actor), fields)) return;

  if (fields.action === "transport_schedule") {
    const range = parseTransportScheduleRefresh(fields);
    if (range) await sendTransportSchedule(client, item, actor, range);
    else await sendConfirmation(client, item, actor, "この送り迎えの一覧は開けません。日付を指定して、もう一度聞いてください。");
    return;
  }
  if (fields.action === "schedule_page") {
    const range = parseLineSchedulePage(fields);
    if (!range) {
      await sendConfirmation(client, item, actor, "この予定一覧は開けません。日付を指定して、もう一度予定を聞いてください。");
      return;
    }
    await sendSchedulePage(client, item, actor, range.startDate, range.endDate, range.page);
    return;
  }

  if (fields.action === "preview_pending" && fields.pending_action_id) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この下書きはすでに確定・期限切れです。最新の内容を確認してください。");
      return;
    }
    await sendPendingActionPreview(client, item, actor, pending.id, pending.action_type, pending.normalized_payload);
    return;
  }

  if (await handleLineTransportPreviewPostback(completionContext(client, item, actor), fields)) return;

  if (await tryHandleLineMustCompletePostback({
    client,
    actorId: actor.user_id,
    householdId: actor.household_id,
    eventId: item.provider_event_id,
    reply: (text, quickReplies) => sendConfirmation(client, item, actor, text, quickReplies),
  }, fields)) return;

  if (fields.action === "cancel_multi_candidate" && fields.pending_action_id && fields.candidate_id) {
    await cancelMultiIntentCandidate(client, item, actor, fields.pending_action_id, fields.candidate_id);
    return;
  }

if (fields.action === "resolve_multi_duplicate" && fields.pending_action_id && fields.candidate_id &&
    (fields.decision === "existing" || fields.decision === "update" || fields.decision === "separate")) {
  await resolveMultiIntentDuplicate(client, item, actor, fields.pending_action_id, fields.candidate_id, fields.decision);
  return;
}

  if (fields.action === "create_partner_invite" && fields.pending_action_id) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この下書きはすでに確定・期限切れです。");
      return;
    }
    await sendPartnerInviteLink(client, item, actor, pending.id);
    return;
  }

  if (fields.action === "clarify_kind" && fields.pending_action_id && fields.kind) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この入力はすでに確定・期限切れです。");
      return;
    }
    if (!["event", "task", "request", "shopping"].includes(fields.kind)) return;
    await beginClarificationForKind(client, item, actor, pending, fields.kind as LineCreationKind);
    return;
  }

  if (fields.action === "edit_pending" && fields.pending_action_id) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この入力はすでに確定・期限切れです。");
      return;
    }
    if (pending.action_type === "assignment_change_request") {
      const marked = await updateEditablePending(client, actor, pending.id, pending.action_type,
        { ...pending.normalized_payload, line_edit_mode: true }, pending.revision, lineEventClock(item).getTime());
      if (!marked) {
        await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。");
        return;
      }
      const quick: LineQuickReplyAction[] = [
        { type: "postback", label: "今回だけ", data: `action=update_pending&pending_action_id=${fields.pending_action_id}&field=scope&value=once`, displayText: "今回だけ" },
        { type: "postback", label: "今週だけ", data: `action=update_pending&pending_action_id=${fields.pending_action_id}&field=scope&value=this_week`, displayText: "今週だけ" },
        { type: "postback", label: "キャンセル", data: `action=cancel_pending&pending_action_id=${fields.pending_action_id}`, displayText: "キャンセル" },
      ];
      await sendConfirmation(client, item, actor, `「${pendingTitle(pending)}」の編集です。変更したい日付・担当・対象、または「文面: …」を送ってください。時刻は元の予定を使います。範囲は下から選べます。`, quick);
      return;
    }
    const editPayload = { ...pending.normalized_payload, line_edit_mode: true };
    const marked = await updateEditablePending(client, actor, pending.id, pending.action_type, editPayload, pending.revision, lineEventClock(item).getTime());
    if (!marked) {
      await sendConfirmation(client, item, actor, "編集を開始できませんでした。元の確認カードからもう一度お試しください。");
      return;
    }
    await sendConfirmation(client, item, actor, "修正したい内容をそのまま送れます。例:「ママじゃなくてパパ」「明日10時に変更」「タイトル: 皮膚科の準備」。下のボタンで選んでも大丈夫です。", editQuickReplies(fields.pending_action_id));
    return;
  }

  if (fields.action === "update_pending" && fields.pending_action_id && fields.field && fields.value) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この入力はすでに確定・期限切れです。");
      return;
    }
    let actionType = pending.action_type;
    const payload = { ...pending.normalized_payload };
    if (actionType === "assignment_change_request" && fields.field !== "scope") {
      await sendConfirmation(client, item, actor, "担当変更は実際の予定を確認して編集します。確認カードの「編集」から、変更したい日付・担当・対象を送ってください。");
      return;
    }
    if (fields.field === "scope" && actionType === "assignment_change_request") {
      payload.scope = fields.value === "this_week" ? "this_week" : "once";
    } else if (fields.field === "date") {
      payload.scheduled_date = fields.value === "tomorrow" ? jstIsoDateOffset(1) : fields.value === "day_after" ? jstIsoDateOffset(2) : jstIsoDateOffset(0);
    } else if (fields.field === "time") {
      const part = fields.value === "morning" || fields.value === "evening" || fields.value === "night" ? fields.value : null;
      payload.daypart = part;
      payload.due_local_time = part ? daypartToLocalTime(part) : null;
    } else if (fields.field === "assignee") {
      const selected = fields.value === "self" ? actor.user_id : fields.value === "papa" || fields.value === "mama" ? await householdUserForRole(client, actor.household_id, fields.value) : null;
      if (!selected) {
        if (fields.value === "papa" || fields.value === "mama") await sendMissingRoleRecovery(client, item, actor, pending.id, fields.value);
        else await sendConfirmation(client, item, actor, "担当者を変更できませんでした。下書きは変更していません。");
        return;
      }
      payload.target_label = fields.value === "papa" ? "パパ" : fields.value === "mama" ? "ママ" : "自分";
      if (actionType === "shopping_item_add") payload.assignee_user_id = selected;
      else if (actionType === "request_create") {
        payload.recipient_user_id = selected;
        delete payload.planned_assignee_user_id;
        if (!payload.shared_message) payload.shared_message = `${String(payload.title ?? "この件")}をお願いできますか？`;
      } else {
        actionType = "task_create_once";
        payload.planned_assignee_user_id = selected;
        delete payload.recipient_user_id;
      }
    } else if (fields.field === "kind") {
      if (fields.value === "task") {
        actionType = "task_create_once";
        payload.planned_assignee_user_id = actor.user_id;
        payload.target_label = "自分";
        delete payload.recipient_user_id;
      } else if (fields.value === "event") {
        actionType = "task_create_once";
        payload.explicit_kind = "event";
        payload.calendar_visibility = "special";
        payload.planned_assignee_user_id = actor.user_id;
        payload.target_label = "自分";
        delete payload.recipient_user_id;
        delete payload.assignee_user_id;
      } else if (fields.value === "shopping") {
        actionType = "shopping_item_add";
        payload.purchase_method = payload.purchase_method ?? "store";
        payload.target_label = "買い物リスト";
        delete payload.recipient_user_id;
        delete payload.planned_assignee_user_id;
      } else if (fields.value === "request") {
        const partner = await partnerUserId(client, actor);
        if (!partner) {
          await sendConfirmation(client, item, actor, "お願いを送る相手がまだ参加していません。");
          return;
        }
        actionType = "request_create";
        payload.recipient_user_id = partner;
        payload.target_label = "パートナー";
        delete payload.planned_assignee_user_id;
        if (!payload.shared_message) payload.shared_message = `${String(payload.title ?? "この件")}をお願いできますか？`;
      }
    }
    delete payload.line_edit_mode;
    const result = await updateEditablePending(client, actor, fields.pending_action_id, actionType, payload, pending.revision, lineEventClock(item).getTime());
    if (!result) return;
    await sendPendingActionPreview(client, item, actor, result.id, result.action_type, result.normalized_payload);
    return;
  }

  if (fields.action === "confirm_pending" && fields.pending_action_id) {
    const pending = await getEditablePending(client, actor, fields.pending_action_id);
    if (!pending) {
      await sendConfirmation(client, item, actor, "この下書きはすでに確定・期限切れです。");
      return;
    }
    if (pending.action_type === "request_accept" || pending.action_type === "request_decline") {
      const { request_id, attempt_id, expected_revision, expected_terms_revision } = pending.normalized_payload;
      if (typeof request_id !== "string") {
        await sendConfirmation(client, item, actor, "このボタンでは返事できません。「お願いの返事」で最新の内容を確認してください。", menuQuickReplies());
        return;
      }
      const response: Record<string, string> = typeof attempt_id === "string" && Number.isSafeInteger(expected_revision)
          && Number(expected_revision) > 0 && Number.isSafeInteger(expected_terms_revision)
          && Number(expected_terms_revision) > 0
        ? {
          action: "mc_request", request_id, attempt_id, revision: String(expected_revision),
          terms_revision: String(expected_terms_revision), request_action: pending.action_type === "request_accept" ? "accept" : "decline",
        }
        : { action: "mc_request_open", request_id };
      await tryHandleLineMustCompletePostback(mustCompleteContext(client, item, actor), response);
      return;
    }
    // A generic card cannot change transport. Its model-filled title/date are
    // classification evidence only, including old cards with an invented year.
    if (detectTransportAssignmentPending(pending.action_type, pending.normalized_payload, lineEventClock(item))) {
      await sendConfirmation(client, item, actor,
        "このカードから送り・お迎えの担当は変更できません。送信・登録はしていません。「今日のお迎えをママに変更」のように、日付と変更後の担当をもう一度送ってください。");
      return;
    }
    const { error } = await client.rpc("server_tx_confirm_pending_action", { p_actor_id: actor.user_id, p_pending_action_id: fields.pending_action_id });
    if (error) {
      console.error("process-line-inbox: confirm_pending failed", error.message);
      await sendConfirmation(client, item, actor, "確定できたか確認できませんでした。元の確認カードからもう一度お試しください。", menuQuickReplies());
      return;
    }
    if (pending.action_type === "task_create_once" && pending.normalized_payload?.calendar_visibility === "special") {
      const choice = eventCalendarChoiceReply(fields.pending_action_id, "special");
      await sendConfirmation(
        client,
        item,
        actor,
        `${pendingConfirmationMessage(pending.action_type)}\n${choice.text}`,
        [...choice.quickReplies, ...menuQuickReplies()],
      );
      return;
    }
    await sendConfirmation(
      client,
      item,
      actor,
      completionHint(pendingConfirmationMessage(pending.action_type)),
      menuQuickReplies(),
    );
    return;
  }

  if (fields.action === "calendar_visibility" && fields.pending_action_id && (fields.value === "hidden" || fields.value === "special")) {
    const { error } = await client.rpc("server_tx_set_line_pending_calendar_visibility", {
      p_actor_id: actor.user_id,
      p_pending_action_id: fields.pending_action_id,
      p_visibility: fields.value,
    });
    if (error) {
      console.error("process-line-inbox: calendar_visibility failed", error.message);
      await sendConfirmation(client, item, actor, "Googleカレンダーの設定を変えられませんでした。アプリの予定の「編集」から変更してください。");
      return;
    }
    const choice = eventCalendarChoiceReply(fields.pending_action_id, fields.value);
    await sendConfirmation(client, item, actor, fields.value === "special" ? "✓ Googleカレンダーに入れます。" : choice.text, fields.value === "special" ? menuQuickReplies() : [...choice.quickReplies, ...menuQuickReplies()]);
    return;
  }

  if (fields.action === "undo_quick_shopping" && fields.pending_action_id) {
    const { data, error } = await client.rpc("server_tx_undo_line_quick_shopping", {
      p_actor_id: actor.user_id,
      p_pending_action_id: fields.pending_action_id,
    });
    if (error) {
      console.error("process-line-inbox: undo_quick_shopping failed", error.message);
      await sendConfirmation(client, item, actor, /OPERATION_IN_PROGRESS/.test(error.message)
        ? "いま追加している途中です。少し待ってから、もう一度「取り消す」を押してください。"
        : "取り消せませんでした。アプリの買い物リストから外してください。");
      return;
    }
    await sendConfirmation(client, item, actor, quickShoppingUndoReply(data as QuickShoppingUndoResult), menuQuickReplies());
    return;
  }

  if (fields.action === "cancel_pending" && fields.pending_action_id) {
    const { error } = await client.rpc("server_tx_cancel_pending_action", { p_actor_id: actor.user_id, p_pending_action_id: fields.pending_action_id });
    if (error) {
      console.error("process-line-inbox: cancel_pending failed", error.message);
      return;
    }
    await sendConfirmation(client, item, actor, "✓ キャンセルしました");
    return;
  }

  if (fields.action === "complete_task" && fields.task_id) {
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    const completionActor = fields.completion_actor === "partner" ? "partner" : "self";
    await completeTaskAndReply(completionContext(client, item, actor), fields.task_id, {
      operationId,
      completionActor,
      completeRemainingSubtasks: fields.complete_remaining === "true",
    });
    return;
  }

  if (fields.action === "shopping_purchase" && fields.item_id) {
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    await purchaseShoppingItemByIdAndReply(completionContext(client, item, actor), fields.item_id, operationId);
    return;
  }

  if (fields.action === "shopping_purchase_all" && fields.ids) {
    await purchaseAllAndReply(completionContext(client, item, actor), fields.ids.split(",").filter(Boolean).slice(0, 6));
    return;
  }

  if (fields.action === "shopping_reopen" && fields.item_id && /^\d+$/.test(fields.revision ?? "")) {
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    await reopenShoppingItemAndReply(completionContext(client, item, actor), fields.item_id, Number(fields.revision), operationId);
    return;
  }

  if (fields.action === "could_not_do_undo" && fields.task_id) {
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    await undoCouldNotDoAndReply(completionContext(client, item, actor), fields.task_id, operationId);
    return;
  }

  if (fields.action === "reopen_task" && fields.task_id && /^\d+$/.test(fields.revision ?? "")) {
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    await reopenTaskAndReply(completionContext(client, item, actor), fields.task_id, Number(fields.revision), operationId);
    return;
  }

  if (fields.action === "prompt_accept_assignment_change" && fields.request_id) {
    if (!fields.attempt_id || !fields.revision || !fields.terms_revision) {
      await sendConfirmation(client, item, actor, "このボタンは古い内容です。お願い一覧から最新の内容を確認してください。", menuQuickReplies());
      return;
    }
    const expectedRevision = Number(fields.revision);
    const expectedTermsRevision = Number(fields.terms_revision);
    const { data: request } = await client.from("requests")
      .select("id,request_kind,status,shared_title,due_at,assignment_scope,recipient_id,assignment_task_instance_id")
      .eq("household_id", actor.household_id)
      .eq("id", fields.request_id)
      .eq("recipient_id", actor.user_id)
      .maybeSingle();
    const { data: attempt } = await client.from("request_attempts")
      .select("id,state,revision,terms_revision,checking_intent")
      .eq("household_id", actor.household_id)
      .eq("request_id", fields.request_id)
      .eq("id", fields.attempt_id)
      .maybeSingle();
    if (!request || request.request_kind !== "assignment_change" || request.status !== "pending"
      || !attempt || !["pending", "checking"].includes(attempt.state)
      || Number(attempt.revision) !== expectedRevision
      || Number(attempt.terms_revision) !== expectedTermsRevision) {
      await sendConfirmation(client, item, actor, "内容が更新されています。お願い一覧から最新の内容を確認してください。", menuQuickReplies());
      return;
    }

    let confirmationRevision = expectedRevision;
    let confirmationTermsRevision = expectedTermsRevision;
    if (attempt.checking_intent !== "assignment_accept") {
      const checkingOperationId = await deterministicOperationId("line-request-checking", item.provider_event_id);
      const { data: checking, error: checkingError } = await client.rpc(
        "server_tx_transition_request_v2",
        requestTransitionArgs(actor.user_id, checkingOperationId, {
          request_id: fields.request_id,
          attempt_id: fields.attempt_id,
          action: "begin_assignment_accept",
          expected_revision: expectedRevision,
          expected_terms_revision: expectedTermsRevision,
        }, "line"),
      );
      if (checking?.state === "expired") {
        await sendConfirmation(client, item, actor, "返事の期限を過ぎています。お願いした人に、もう一度送ってもらってください。", menuQuickReplies());
        return;
      }
      if (checkingError || checking?.state !== "checking"
        || !Number.isSafeInteger(Number(checking?.revision))
        || !Number.isSafeInteger(Number(checking?.terms_revision))) {
        await sendConfirmation(client, item, actor, "お願いの内容が変わりました。「お願いの返事」で最新の内容を確認してください。", menuQuickReplies());
        return;
      }
      confirmationRevision = Number(checking.revision);
      confirmationTermsRevision = Number(checking.terms_revision);
    }

    let hasDependentChanges = false;
    if (request.assignment_task_instance_id) {
      const { data: anchor } = await client.from("task_instances")
        .select("scheduled_date,task_definition_id")
        .eq("household_id", actor.household_id)
        .eq("id", request.assignment_task_instance_id)
        .maybeSingle();
      if (anchor?.task_definition_id && anchor.scheduled_date) {
        const { data: definition } = await client.from("task_definitions")
          .select("code")
          .eq("household_id", actor.household_id)
          .eq("id", anchor.task_definition_id)
          .maybeSingle();
        const strategies = definition?.code === "pickup"
          ? ["pickup_assignee", "nonpickup_adult"]
          : definition?.code === "dropoff"
          ? ["dropoff_assignee"]
          : [];
        if (strategies.length > 0) {
          const { data: rules } = await client.from("recurrence_rules")
            .select("id")
            .eq("household_id", actor.household_id)
            .in("assignee_strategy", strategies);
          const ruleIds = (rules ?? []).map((row) => row.id);
          if (ruleIds.length > 0) {
            const { count } = await client.from("task_instances")
              .select("id", { count: "exact", head: true })
              .eq("household_id", actor.household_id)
              .eq("scheduled_date", anchor.scheduled_date)
              .in("recurrence_rule_id", ruleIds)
              .in("status", ["todo", "in_progress"]);
            hasDependentChanges = (count ?? 0) > 0;
          }
        }
      }
    }

    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "引き受ける内容を確認してください。",
      message: buildAssignmentAcceptanceConfirmFlex({
        requestId: fields.request_id,
        attemptId: fields.attempt_id,
        revision: confirmationRevision,
        termsRevision: confirmationTermsRevision,
        title: String(request.shared_title ?? "担当変更"),
        workDueAt: typeof request.due_at === "string" ? request.due_at : null,
        scope: request.assignment_scope === "this_week" ? "this_week" : "once",
        hasDependentChanges,
      }),
      dedupKey: `line-assignment-accept-prompt:${item.provider_event_id}`,
    });
    return;
  }

  if (fields.action === "cancel_accept_assignment_change") {
    await sendConfirmation(client, item, actor, "担当は確定していません。「お願いの返事」から確認を再開できます。", [
      { type: "message", label: "お願いを確認", text: "お願いの返事" },
    ]);
    return;
  }

  if ((fields.action === "accept_assignment_change" || fields.action === "decline_assignment_change") && fields.request_id) {
    if (!fields.attempt_id || !fields.revision || !fields.terms_revision) {
      await sendConfirmation(client, item, actor, "このボタンは古い内容です。お願い一覧から最新の内容を確認してください。", menuQuickReplies());
      return;
    }
    const expectedRevision = Number(fields.revision);
    const expectedTermsRevision = Number(fields.terms_revision);
    if (fields.action === "accept_assignment_change") {
      const { data: currentAttempt } = await client.from("request_attempts")
        .select("state,revision,terms_revision")
        .eq("household_id", actor.household_id)
        .eq("request_id", fields.request_id)
        .eq("id", fields.attempt_id)
        .maybeSingle();
      if (!isLineAssignmentAcceptanceReady(currentAttempt, expectedRevision, expectedTermsRevision)) {
        await sendConfirmation(
          client,
          item,
          actor,
          "最終確認が必要です。最新のお願いから「引き受ける」を押し、確認画面で確定してください。",
          menuQuickReplies(),
        );
        return;
      }
    }
    const operationId = await deterministicOperationId("line-request-transition", item.provider_event_id);
    const { data, error } = await client.rpc("server_tx_transition_request_v2", requestTransitionArgs(actor.user_id, operationId, {
      request_id: fields.request_id, attempt_id: fields.attempt_id,
      action: fields.action === "accept_assignment_change" ? "accept" : "decline",
      expected_revision: expectedRevision, expected_terms_revision: expectedTermsRevision,
    }, 'line'));
    if (error) {
      await sendConfirmation(client, item, actor, "内容が更新されています。お願い一覧から最新の内容を確認してください。", menuQuickReplies());
      return;
    }
    let acceptedText = "✓ 引き受けました";
    if (data?.state === "accepted") {
      const { data: requestSummary } = await client.from("requests")
        .select("shared_title,due_at,assignment_scope")
        .eq("household_id", actor.household_id)
        .eq("id", fields.request_id)
        .maybeSingle();
      const dueLabel = requestSummary?.due_at
        ? new Intl.DateTimeFormat("ja-JP", {
          timeZone: "Asia/Tokyo", month: "numeric", day: "numeric",
          hour: "2-digit", minute: "2-digit", hour12: false,
        }).format(new Date(String(requestSummary.due_at)))
        : null;
      const scopeLabel = requestSummary?.assignment_scope === "this_week" ? "今週だけ" : "今回だけ";
      acceptedText = `✓ 引き受けました\n${dueLabel ? dueLabel + " " : ""}${String(requestSummary?.shared_title ?? "担当変更")}\n${scopeLabel}`;
    }
    await sendConfirmation(client, item, actor, data?.reproposal_required
      ? "この依頼は期限切れです。新しい担当変更のお願いとして再提案してください。"
      : data?.state === "accepted" ? acceptedText
        : data?.state === "declined" ? "今回は難しいと相手に返しました。担当はそのままです。"
        : "お願いの最新の状態を確認してください。", menuQuickReplies());
    return;
  }

  if ((fields.action === "accept_request" || fields.action === "decline_request") && fields.request_id) {
    await tryHandleLineMustCompletePostback(mustCompleteContext(client, item, actor), {
      action: "mc_request_open", request_id: fields.request_id,
    });
    return;
  }

  if (fields.action === "routine_item" && fields.session_id && fields.task_instance_id && fields.value) {
    const allowed = ["complete", "partner_handled", "skip", "failed", "cancelled", "rescheduled", "unknown"];
    if (!allowed.includes(fields.value)) {
      console.warn("process-line-inbox: invalid routine_item value", { value: fields.value });
      return;
    }
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    const { error } = await client.rpc("server_tx_routine_session_item_action_v3", {
      p_actor_id: actor.user_id,
      p_operation_id: operationId,
      p_session_id: fields.session_id,
      p_task_instance_id: fields.task_instance_id,
      p_action: fields.value,
      p_source: "line",
      p_rescheduled_to: fields.value === "rescheduled" ? jstIsoDateOffset(1) : null,
      p_reconciliation_operation_id: null,
    });
    if (error) {
      console.error("process-line-inbox: routine_item postback failed", error.message);
      if (error.message === "TASK_TERMINAL") await sendStaleSessionReply(client, item, actor, fields.session_id, null);
      return;
    }
    const labels: Record<string, string> = {
      complete: "✓ 完了にしました",
      partner_handled: "✓ 相手対応にしました",
      failed: "− 今日はなし（実施せず）として記録しました",
      skip: "✓ 今回は不要にしました",
      cancelled: "✓ 中止にしました",
      rescheduled: "✓ 明日に再予定しました",
      unknown: "✓ 不明として記録しました",
    };
    const itemLabel = labels[fields.value] ?? "✓ 記録しました";
    const session = await getRoutineSession(client, actor.user_id, fields.session_id);
    const remaining = session?.items ?? [];
    const candidates = fields.value === "unknown"
      ? remaining.filter((candidate) => candidate.task_instance_id !== fields.task_instance_id)
      : remaining;
    const next = session ? pickNextUnfinished(candidates) : null;
    if (next) await sendItemPrompt(client, item, actor, fields.session_id, next, itemLabel);
    else await sendConfirmation(client, item, actor, `${itemLabel}\n\n✓ 全項目の回答が終わりました！`);
    return;
  }

  if (fields.action === "routine_item_mode" && fields.session_id) {
    const session = await getRoutineSession(client, actor.user_id, fields.session_id);
    if (!session || !session.can_act) {
      await sendStaleSessionReply(client, item, actor, fields.session_id, session?.current_session_id ?? null);
      return;
    }
    const next = pickNextUnfinished(session.items);
    if (next) await sendItemPrompt(client, item, actor, fields.session_id, next);
    else await sendConfirmation(client, item, actor, "✓ 未完了の項目はありません");
    return;
  }

  if (fields.action === "routine_item_next" && fields.session_id) {
    const session = await getRoutineSession(client, actor.user_id, fields.session_id);
    if (!session || !session.can_act) {
      await sendStaleSessionReply(client, item, actor, fields.session_id, session?.current_session_id ?? null);
      return;
    }
    const next = pickNextUnfinished(session.items, fields.task_instance_id ?? null);
    if (next) await sendItemPrompt(client, item, actor, fields.session_id, next);
    else await sendConfirmation(client, item, actor, "✓ 未完了の項目はありません");
    return;
  }

  if (fields.action === "routine_complete" && fields.session_id && fields.value) {
    if (!["complete_all", "skip_incomplete"].includes(fields.value)) {
      console.warn("process-line-inbox: invalid routine_complete value", { value: fields.value });
      return;
    }
    const operationId = await deterministicOperationId("line-postback", item.provider_event_id);
    const { error } = await client.rpc("server_tx_complete_routine_session", {
      p_actor_id: actor.user_id,
      p_operation_id: operationId,
      p_session_id: fields.session_id,
      p_disposition: fields.value,
      p_source: "line",
    });
    if (error) {
      console.error("process-line-inbox: routine_complete postback failed", error.message);
      if (error.message === "TASK_TERMINAL") await sendStaleSessionReply(client, item, actor, fields.session_id, null);
      return;
    }
    const sessionLabel = fields.value === "complete_all" ? "✓ 全部完了にしました" : "✓ 今回は不要にしました";
    await sendConfirmation(client, item, actor, sessionLabel);
    return;
  }

  if (fields.action === "routine_skip_prompt" && fields.session_id) {
    const session = await getRoutineSession(client, actor.user_id, fields.session_id);
    if (!session || !session.can_act) {
      await sendStaleSessionReply(client, item, actor, fields.session_id, session?.current_session_id ?? null);
      return;
    }
    const confirmQuickReply: LineQuickReplyAction[] = [
      { type: "postback", label: "はい、今回は不要", data: `action=routine_complete&session_id=${fields.session_id}&value=skip_incomplete`, displayText: "はい、今回は不要" },
      { type: "postback", label: "戻る", data: "action=routine_cancel_prompt", displayText: "戻る" },
    ];
    await sendConfirmation(client, item, actor, "未完了の項目を「今回は不要」にしますか？", confirmQuickReply);
    return;
  }

  if (fields.action === "routine_cancel_prompt") {
    await sendConfirmation(client, item, actor, "キャンセルしました。変更はありません。");
    return;
  }

  console.warn("process-line-inbox: unrecognized postback action", { action: fields.action ?? null });
}

async function handleText(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor | null,
  text: string,
): Promise<void> {
  const linkClaim = await tryClaimLinkToken(client, item.source_external_user_id, text);
  if (linkClaim !== "not_token") {
    if (linkClaim === "claimed") {
      const linkedActor = await resolveActor(client, item.source_external_user_id);
      if (linkedActor) {
        await sendConfirmation(
          client,
          item,
          linkedActor,
          lineLinkWelcomeText(),
          menuQuickReplies(),
        );
      }
    } else if (!actor) {
      await replyToUnlinked(client, item, LINK_REJECTED_TEXT);
    }
    return;
  }
  if (!actor) {
    await replyToUnlinked(client, item, NOT_LINKED_TEXT);
    return;
  }
  if (item.source_external_user_id && text.length <= 80) {
    const pending = await pendingChild(client, actor.user_id, item.source_external_user_id);
    const child = pending && matchChild(text, pending.contexts);
    if (pending && child) {
      await resolveChild(client, actor.user_id, pending, child,
        (message, actions) => sendConfirmation(client, item, actor, message, actions),
        Deno.env.get("APP_BASE_URL") ?? "");
      return;
    }
  }
  if (preservesRequestTopic(text)) {
    await logLineTurn(client, actor.user_id, "user", text);
    if (await tryHandleLineMustCompleteText(mustCompleteContext(client, item, actor), text)) return;
  }
  await clearLineRequestContext(mustCompleteContext(client, item, actor));

  const inputText = text;
  const shoppingEdit = parseShoppingEdit(text);
  if (shoppingEdit) {
    await logLineTurn(client, actor.user_id, "user", text);
    await handleShoppingEdit(completionContext(client, item, actor), shoppingEdit);
    return;
  }
  const eventClock = lineEventClock(item);
  const transportSchedule = transportScheduleInquiry(text, eventClock);
  if (transportSchedule) {
    await logLineTurn(client, actor.user_id, "user", text);
    if (transportSchedule === "invalid_date") {
      await sendConfirmation(client, item, actor, "日付を確認できませんでした。「12/8のお迎えを教えて」のように聞いてください。");
    } else await sendTransportSchedule(client, item, actor, transportSchedule);
    return;
  }
  let transportText = text;
  if (parseTransportAssignmentCorrection(text)) {
    let turns: unknown = null;
    try {
      const result = await client.rpc("server_read_line_turns", {
        p_actor_id: actor.user_id, p_limit: 30, p_within: "15 minutes",
      });
      if (!result.error) turns = result.data;
    } catch { /* A failed context read must never create a replacement event. */ }
    const correction = resolveTransportCorrectionContext(turns, text, eventClock);
    if (correction.kind !== "resolved") {
      await logLineTurn(client, actor.user_id, "user", text);
      await sendConfirmation(client, item, actor,
        "変更後の担当は分かりましたが、変更する日付と送り・お迎えを確認できませんでした。担当は変更していません。「11/5のお迎えをパパに変更」のように対象も添えて送ってください。");
      return;
    }
    transportText = correction.text;
  }

  // Explicit transport changes bind to the actual occurrence, before either an
  // old draft or a model-generated light request can capture the same sentence.
  const transport = await resolveLineTransportAssignment({
    client, actorId: actor.user_id, householdId: actor.household_id,
    appBaseUrl: Deno.env.get("APP_BASE_URL") ?? "",
    nativePreview: true,
    // Relative dates name the sender's day, even if a queued webhook is first
    // processed after midnight. Confirmation stores that absolute occurrence.
    now: eventClock,
  }, transportText);
  if (transport.kind === "review") {
    await logLineTurn(client, actor.user_id, "user", text);
    await openLineTransportPreview(completionContext(client, item, actor), transport);
    return;
  }
  if (transport.kind === "reply") {
    await logLineTurn(client, actor.user_id, "user", text);
    await sendConfirmation(client, item, actor, transport.text);
    return;
  }
  const canonicalPickupRequest = transport.kind === "legacy_pickup";

  // Short agreement reports refer only to a server-issued transport preview.
  // Read context before logging this new user turn; preserve user/assistant order
  // when a handled response is emitted. The language model cannot replace this
  // confirmation with a conversational "了解".
  let transportFollowUpLogged = false;
  if (!canonicalPickupRequest && await handleLineTransportPreviewText({
    ...completionContext(client, item, actor),
    reply: async (replyText, quickReplies) => {
      if (!transportFollowUpLogged) {
        await logLineTurn(client, actor.user_id, "user", text);
        transportFollowUpLogged = true;
      }
      await sendConfirmation(client, item, actor, replyText, quickReplies);
    },
  }, text)) return;

  // The conversation so far is read BEFORE this message is stored, so the model sees
  // "what was said before" and the new message separately (lineUnderstand.ts).
  const pendingDraft = await getLineConversationPending(client, actor, item.source_external_user_id);
  if (!canonicalPickupRequest && pendingDraft && pendingDraft.status !== "draft" &&
    linePendingFollowUpKindForContext(text, { status: pendingDraft.status, title: pendingTitle(pendingDraft) })) {
    await logLineTurn(client, actor.user_id, "user", text);
    if (await tryHandlePendingReferent(client, item, actor, text, pendingDraft)) return;
  }
  const reportedDate = completionDate(text, jstIsoDateOffset(0));
  const snapshot = canonicalPickupRequest || isFixedShortcutText(text) || !(await understandEnabled(client))
    ? null
    : await loadSnapshot(client, {
      actorId: actor.user_id,
      householdId: actor.household_id,
      today: reportedDate ?? jstIsoDateOffset(0),
      pending: pendingDraft,
    });
  await logLineTurn(client, actor.user_id, "user", text);

  // Fixed menu commands (入力, 待ち, 買い物担当, 相談メモ：…) are buttons, not language.
  if (await tryHandleLineMustCompleteText({
    client,
    actorId: actor.user_id,
    householdId: actor.household_id,
    eventId: item.provider_event_id,
    reply: (replyText, quickReplies) => sendConfirmation(client, item, actor, replyText, quickReplies),
  }, text)) return;

  // 「10/24の予定見せて」 is answered from the date as written, before the model is asked: the
  // model sometimes returned the wrong year (owner report 2026-10-11).
  const askedDate = scheduleDateInquiry(text, jstIsoDateOffset(0));
  if (askedDate) {
    await sendLineSchedule(client, item, actor, askedDate as ScheduleRange, `${formatScheduleDate(askedDate)}の予定を見てみたよ👇`);
    return;
  }

  // Owner instruction 2026-09-30: the AI decides FIRST what the message means and what
  // to do, with the conversation and the household in front of it. The phrase-pattern
  // chain further down is only the fallback (model unavailable, unusable answer, or an
  // operation the model hands back).
  let routedCreate = canonicalPickupRequest;
  if (snapshot) {
    // A dated bulk report ("昨日のは全部やった") is handled before the model is asked, so
    // it does not spend one of the per-minute AI calls on an answer that is never used.
    if (await tryHandleDayCompletion(completionContext(client, item, actor), text)) return;
    const modelSetting = await understandModelSetting(client);
    const understood = await understandLineText(snapshot, text, makeGeminiProvider(
      () => reserveAiCall(client),
      modelSetting,
      undefined,
      undefined,
      (model) => markUnderstandModelBusy(client, model),
    ));
    if (understood.plan) {
      const plan = understood.plan;
      console.info("process-line-inbox: understood", {
        understanding: plan.understanding.slice(0, 120),
        actions: plan.actions.map((a) => a.type),
        confidence: plan.confidence,
      });
      const collected: Array<{ text: string; quick?: LineQuickReplyAction[] }> = [];
      const collect = (replyText: string, quick?: LineQuickReplyAction[]) => {
        collected.push({ text: replyText, quick });
        return Promise.resolve();
      };
      const drain = () => collected.splice(0, collected.length);
      const collectingCompletion: CompletionContext = { ...completionContext(client, item, actor), reply: collect };
      const outcome = await runPlan(plan, snapshot, {
        showShopping: async (who) => {
          await answerShoppingList({ client, actorId: actor.user_id, householdId: actor.household_id, reply: (t) => collect(t) }, who);
          return drain();
        },
        markBought: async (items) => {
          if (items.length === 1) {
            const opId = await deterministicOperationId("line-understand", item.provider_event_id, items[0].id);
            await purchaseShoppingItemAndReply(collectingCompletion, items[0], opId);
          } else {
            await purchaseAllAndReply(collectingCompletion, items.map((i) => i.id));
          }
          return drain();
        },
        buyPart: async (shoppingItem, bought, remaining) => {
          await buyPartOfShoppingItemAndReply(
            collectingCompletion,
            shoppingItem,
            bought,
            remaining,
            await deterministicOperationId("line-understand", item.provider_event_id, shoppingItem.id, "part"),
          );
          return drain();
        },
        completeTask: async (task, by, modelPartnerCodes) => {
          // Codmon: the model's reading of "Xはやってあった" plus the phrase parser's, merged.
          const codmon = task.code === "codmon_submit" ? parseCodmonSentReport(text) : null;
          const partnerCodes = [...new Set([...(modelPartnerCodes ?? []), ...(codmon?.partnerCodes ?? [])])];
          await completeTaskAndReply(collectingCompletion, task.id, {
            operationId: await deterministicOperationId("line-understand", item.provider_event_id, task.id),
            title: task.title,
            code: task.code,
            completionActor: by,
            partnerInputCodes: partnerCodes.length ? partnerCodes : undefined,
            unreadNotes: codmon?.unreadNotes,
          });
          return drain();
        },
        completeSubtask: (task, ref, by) => completeLineSubtask({
          client, actorId: actor.user_id, householdId: actor.household_id, eventId: item.provider_event_id,
          operationId: (...parts) => deterministicOperationId("line-progress", item.provider_event_id, ...parts),
        }, task, ref, by),
        recordProgress: (task, action) => recordLineProgress({
          client, actorId: actor.user_id, householdId: actor.household_id, eventId: item.provider_event_id,
          operationId: (...parts) => deterministicOperationId("line-progress", item.provider_event_id, ...parts),
        }, task, action),
        couldNotDo: async (task) => {
          await couldNotDoAndReply(collectingCompletion, task.id, {
            operationId: await deterministicOperationId("line-understand", item.provider_event_id, task.id),
            title: task.title,
          });
          return drain();
        },
        cancelDraft: async () => {
          if (pendingDraft) {
            await client.rpc("server_tx_cancel_pending_action", { p_actor_id: actor.user_id, p_pending_action_id: pendingDraft.id });
          }
          return [{ text: `✓ さきほどの入力（${pendingTitle(pendingDraft!)}）を取り消しました。`, quick: menuQuickReplies() }];
        },
        showSchedule: (range, lead) => sendLineSchedule(client, item, actor, range, lead || undefined),
        send: (replyText, quick) => sendConfirmation(client, item, actor, replyText, quick as LineQuickReplyAction[] | undefined),
      }, text);
      if (outcome.done) return;
      if (outcome.pendingReply) await sendConfirmation(client, item, actor, outcome.pendingReply);
      const multipleSchedules = plan.actions.filter((action) => action.type === 'create').length > 1 || leadingScheduleDates(text).length > 1;
      if (multipleSchedules && outcome.continueWith.mode === 'create') {
        const candidates = await buildMultiIntentPendingCandidates(client, item, actor, text);
        if (candidates.length > 1 && await tryCreateMultiIntentReview(client, item, actor, inputText, candidates)) return;
      }
      if (!multipleSchedules && outcome.continueWith.draft && await applyUnderstoodDraft(client, item, actor, {
        mode: outcome.continueWith.mode,
        draft: outcome.continueWith.draft,
        pending: pendingDraft,
        partnerLabel: snapshot.partner,
        rawText: text,
      })) return;
      text = multipleSchedules ? text : outcome.continueWith.text;
      routedCreate = outcome.continueWith.mode === "create";
    } else if (rejectedPartialPlanNeedsClarification(understood.parsed, text)) {
      await sendConfirmation(client, item, actor, "どの作業の、どの項目を済ませたか確認したいです。「今日」または「昨日の作業」で最新の状態を確認して、対象を添えてもう一度送ってください。作業全体の完了や新しい作業の作成は行っていません。", menuQuickReplies());
      return;
    } else if (understood.raw !== null) {
      console.warn("process-line-inbox: understanding unusable, using the fallback handlers");
    }
  }

  if (!routedCreate) {
    if (!snapshot && await tryHandleDayCompletion(completionContext(client, item, actor), text)) return;
    if (await tryHandleReadOnlyText(client, item, actor, text)) return;
    // "何を買えばいい？" is answered with the shopping list, not turned into a draft.
    if (await tryHandleShoppingListQuestion({
      client,
      actorId: actor.user_id,
      householdId: actor.household_id,
      reply: (replyText) => sendConfirmation(client, item, actor, replyText),
    }, text)) return;
    // "買ったよ" marks the matching shopping-list item bought instead of drafting a new task.
    if (await tryHandleShoppingPurchaseReport(completionContext(client, item, actor), text)) return;
    // A short "done" report is matched to one of the sender's open tasks for today
    // instead of becoming an unmatched actual-record draft.
    if (reportedDate && await tryHandleCompletionReport({ ...completionContext(client, item, actor), today: reportedDate }, text.replace(/^(?:昨日|一昨日|今日|明日|\d{1,2}\/\d{1,2})(?:の)?(?:は)?/u, ''))) return;
    if (await tryHandleCompletionReport(completionContext(client, item, actor), text)) return;
    if (await tryHandlePendingReferent(client, item, actor, text)) return;
    if (await tryApplyLineTextEdit(client, item, actor, text)) return;
  }

  const nonMutationDisposition = routedCreate ? null : lineNonMutationDisposition(text);
  if (nonMutationDisposition) {
    const reply = nonMutationDisposition === "ambiguous"
      ? ambiguousAddresseeReply()
      : await buildAssistantConversationReply(text);
    await sendConfirmation(client, item, actor, reply);
    return;
  }

  const starterKind = lineCreationStarterKind(text);
  const semanticCandidates = starterKind || canonicalPickupRequest
    ? []
    : await buildMultiIntentPendingCandidates(client, item, actor, text);

  // A zero-candidate semantic result must not silently become a generic
  // mutation draft. High-confidence pickup handoff remains an explicit
  // deterministic action boundary; everything else fails closed to the
  // assistant conversation path. This also makes provider-unavailable /
  // unrecognized free text safe instead of inventing a mutation kind.
  if (!starterKind && semanticCandidates.length === 0 && !isPickupAssignmentChangeText(text)) {
    await sendConfirmation(client, item, actor, await buildAssistantConversationReply(text));
    return;
  }

  const semanticCandidate = semanticCandidates.length === 1 ? semanticCandidates[0] : null;
  const needsCandidateReview = semanticCandidates.length > 1 || semanticCandidates.some((candidate) =>
    candidate.missing_fields.length > 0 || Boolean(candidate.duplicate_match)
  );
  if (needsCandidateReview && await tryCreateMultiIntentReview(client, item, actor, inputText, semanticCandidates)) return;

  let assignmentPayload: Record<string, unknown> | null = null;

  if (!starterKind && isPickupAssignmentChangeText(text)) {
    const scheduledDate = resolveJapanesePickupDate(text, eventClock);
    const { data: definition } = await client.from("task_definitions").select("id").eq("household_id", actor.household_id).eq("code", "pickup").maybeSingle();
    const { data: task } = definition && scheduledDate
      ? await client.from("task_instances").select("id,title,due_at,scheduled_date").eq("household_id", actor.household_id).eq("task_definition_id", definition.id).eq("scheduled_date", scheduledDate).eq("planned_assignee_id", actor.user_id).in("status", ["todo", "in_progress"]).maybeSingle()
      : { data: null };
    const partner = await partnerUserId(client, actor);
    if (task && partner) {
      assignmentPayload = {
        task_id: task.id,
        recipient_user_id: partner,
        raw_text: text,
        shared_message: rewritePickupRequest(text),
        scope: "once",
        title: task.title,
        due_at: task.due_at,
        scheduled_date: task.scheduled_date,
      };
    }
  }

  let actionType: string;
  let payload: Record<string, unknown>;
  const fallbackDate = groundLineSourceDate(text, null, eventClock);
  if (!assignmentPayload && (starterKind || !semanticCandidate) && fallbackDate.kind === "ambiguous") {
    await sendConfirmation(client, item, actor, "登録する日付を一つに特定できませんでした。日付を確認してもう一度送ってください。まだ新しい作業は作成していません。");
    return;
  }
  const eventDate = new Date(eventClock.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  const fallbackScheduledDate = fallbackDate.kind === "grounded" ? fallbackDate.date : eventDate;
  if (assignmentPayload) {
    actionType = "assignment_change_request";
    payload = assignmentPayload;
  } else if (starterKind) {
    actionType = "needs_pwa_review";
    const due = correctionTime(text);
    payload = {
      raw_text: text,
      clarification_kind: starterKind,
      scheduled_date: fallbackScheduledDate,
      due_local_time: due === undefined ? null : due,
      daypart: /朝/.test(text) ? "morning" : /夕方/.test(text) ? "evening" : /夜/.test(text) ? "night" : null,
    };
  } else if (semanticCandidate) {
    actionType = semanticCandidate.action_type;
    payload = { ...semanticCandidate.payload, raw_text: text };
  } else {
    actionType = "needs_pwa_review";
    payload = {
      raw_text: text,
      scheduled_date: fallbackScheduledDate,
      due_local_time: correctionTime(text) ?? null,
    };
  }

  const operationId = semanticCandidate && !assignmentPayload && !starterKind
    ? semanticCandidate.operation_id
    : await deterministicOperationId("line-text", item.provider_event_id);
  if (["request_create", "task_create_once"].includes(actionType)) {
    payload.raw_text = inputText;
    const date = groundLineSourceDate(inputText,
      typeof payload.scheduled_date === "string" ? payload.scheduled_date : null,
      lineEventClock(item));
    if (date.kind === "ambiguous") {
      await sendConfirmation(client, item, actor, "日付を一つに特定できないため、まだ登録していません。登録する日付を確認してください。");
      return;
    }
    if (date.kind === "grounded") payload.scheduled_date = date.date;
  }
  if (await refuseGenericTransportDraft(client, item, actor, payload, actionType)) return;
  const { data: pendingData, error } = await client.rpc("server_tx_create_pending_action", {
    p_actor_id: actor.user_id,
    p_household_id: actor.household_id,
    p_operation_id: operationId,
    p_source: "line",
    p_action_type: actionType,
    p_normalized_payload: payload,
    p_ttl_minutes: PENDING_ACTION_TTL_MINUTES,
  });
  if (error) {
    console.error("process-line-inbox: create_pending_action failed", error.message);
    return;
  }
  const pendingActionId = pendingData?.pending_action_id as string | undefined;
  if (pendingActionId && semanticCandidate && actionType === "shopping_item_add" &&
    isQuickShoppingInput([semanticCandidate]) &&
    await tryQuickShoppingAdd(client, item, actor, pendingActionId, [semanticCandidate.title])) return;
  if (pendingActionId && actionType !== "needs_pwa_review") {
    await sendPendingActionPreview(client, item, actor, pendingActionId, actionType, payload);
    return;
  }
  if (pendingActionId) {
    const pending = await getEditablePending(client, actor, pendingActionId);
    if (!pending) return;
    const knownKind = payload.clarification_kind;
    if (knownKind === "event" || knownKind === "task" || knownKind === "request" || knownKind === "shopping") {
      await beginClarificationForKind(client, item, actor, pending, knownKind);
      return;
    }
    await replyOrEnqueuePush(client, {
      replyToken: item.payload.replyToken,
      lineUserId: item.source_external_user_id,
      householdId: actor.household_id,
      recipientUserId: actor.user_id,
      text: "登録する種類を確認してください。",
      message: buildIntentClarificationFlex({ pendingActionId, scheduleHint: scheduleLabel(payload) }),
      dedupKey: `line-clarify-kind:${item.provider_event_id}`,
    });
  }
}

const DRAFT_EDITABLE_TYPES = new Set(["task_create_once", "request_create", "shopping_item_add", "needs_pwa_review", "assignment_change_request"]);

/**
 * The model filled in the draft (title with the child's name and the count, date,
 * morning/evening, who does it) from the whole conversation: it goes into the card as it
 * is. Before, only a sentence was handed on, and a second parse of it lost those details
 * (live 2026-09-30 23:17-23:18). False = could not be used; the caller takes the old path.
 */
async function applyUnderstoodDraft(
  client: SupabaseClient,
  item: WebhookInboxItem,
  actor: LineActor,
  opts: {
    mode: "create" | "edit" | "legacy";
    draft: DraftSpec;
    pending: EditablePendingAction | null;
    partnerLabel: string;
    rawText: string;
  },
): Promise<boolean> {
  const sourceDate = opts.draft.kind === "shopping"
    ? { kind: "unchanged" as const, date: opts.draft.date }
    : groundLineSourceDate(opts.rawText, opts.draft.date, lineEventClock(item));
  if (sourceDate.kind === "ambiguous") {
    await sendConfirmation(client, item, actor, "日付を一つに特定できないため、まだ登録していません。登録する日付を確認してください。");
    return true;
  }
  const sourceDraft = { ...opts.draft, date: sourceDate.date };
  const ctx = {
    actorId: actor.user_id,
    partnerId: await partnerUserId(client, actor),
    partnerLabel: opts.partnerLabel,
    today: new Date(lineEventClock(item).getTime() + 9 * 3600_000).toISOString().slice(0, 10),
  };
  if (opts.mode === "edit") {
    const pending = opts.pending;
    if (!pending || pending.status !== "draft" || !DRAFT_EDITABLE_TYPES.has(pending.action_type)) return false;
    if (pending.action_type === "assignment_change_request") {
      // Model understanding never rewrites a linked occurrence into a new task.
      // The existing assignment editor resolves date/role edits against real tasks.
      return await tryApplyLineTextEdit(client, item, actor, opts.rawText);
    }
    const built = draftToPending(sourceDraft, ctx, pending.normalized_payload);
    if (!built) return false;
    if (await refuseGenericTransportDraft(client, item, actor, { ...built.payload, raw_text: opts.rawText }, built.actionType)) return true;
    const updated = await updateEditablePending(client, actor, pending.id, built.actionType, built.payload, pending.revision, lineEventClock(item).getTime());
    if (!updated) {
      await sendConfirmation(client, item, actor, "下書きが更新されています。最新の確認カードから編集し直してください。新しい作業やお願いは作成していません。");
      return true;
    }
    await sendPendingActionPreview(client, item, actor, updated.id, updated.action_type, updated.normalized_payload);
    return true;
  }
  if (opts.mode !== "create") return false;
  const draft = inferredNight(sourceDraft.title) && !/\d{1,2}(?:時|:\d{2})/u.test(opts.rawText)
    ? { ...sourceDraft, time: null, daypart: 'night' as const }
    : sourceDraft;
  const built = draftToPending(draft, ctx);
  if (!built) return false;
  const payload = { ...built.payload, raw_text: opts.rawText };
  if (await refuseGenericTransportDraft(client, item, actor, payload, built.actionType)) return true;
  const { data, error } = await client.rpc("server_tx_create_pending_action", {
    p_actor_id: actor.user_id,
    p_household_id: actor.household_id,
    p_operation_id: await deterministicOperationId("line-understand-draft", item.provider_event_id),
    p_source: "line",
    p_action_type: built.actionType,
    p_normalized_payload: payload,
    p_ttl_minutes: PENDING_ACTION_TTL_MINUTES,
  });
  const pendingActionId = (data as { pending_action_id?: string } | null)?.pending_action_id;
  if (error || !pendingActionId) {
    console.error("process-line-inbox: understood draft not stored", error?.message);
    return false;
  }
  const shoppingTitle = typeof built.payload.title === "string" ? built.payload.title.trim() : "";
  if (built.actionType === "shopping_item_add" && shoppingTitle &&
    await tryQuickShoppingAdd(client, item, actor, pendingActionId, [shoppingTitle])) return true;
  await sendPendingActionPreview(client, item, actor, pendingActionId, built.actionType, payload);
  return true;
}

async function processItem(client: SupabaseClient, item: WebhookInboxItem): Promise<void> {
  const actor = await resolveActor(client, item.source_external_user_id);
  if (item.payload.type === "postback") await handlePostback(client, item, actor);
  else if (item.payload.type === "message" && item.payload.message?.type === "text") {
    await handleText(client, item, actor, item.payload.message.text ?? "");
  } else if (item.payload.type === "follow" && !actor) {
    await replyToUnlinked(client, item, FOLLOW_UNLINKED_TEXT);
  }
}

Deno.serve(
  withServiceHandler(async (req) => {
    requireWorkerToken(req);
    // Evaluation of the understanding step against the real model: no database, no LINE.
    // Worker-token only. Lets the prompt be checked with real Gemini before and after a
    // change (the development environment has no Gemini key).
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    if (body.mode === "understand_eval") {
      const evalClient = createServiceRoleClient();
      // `model` compares a candidate before it is switched on; default = the live setting.
      const setting = typeof body.model === "string" ? body.model : await understandModelSetting(evalClient);
      // `thinking` compares Gemini 3 thinking levels ("none" = the model's own default).
      const thinking = body.thinking === "none" ? null
        : ["minimal", "low", "medium", "high"].includes(String(body.thinking)) ? body.thinking as GeminiThinkingLevel
        : UNDERSTAND_THINKING_LEVEL;
      return jsonResponse(await evaluateUnderstanding(
        body.cases,
        makeGeminiProvider(() => reserveAiCall(evalClient), setting, thinking),
        resolveUnderstandModel(setting),
      ));
    }
    const client = createServiceRoleClient();
    const { data: batchData, error: claimError } = await client.rpc("server_tx_claim_webhook_inbox_batch", {
      p_worker_id: WORKER_ID,
      p_limit: BATCH_LIMIT,
      p_lease_seconds: LEASE_SECONDS,
    });
    if (claimError) {
      console.error("process-line-inbox: claim batch failed", claimError.message);
      return new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "internal error" } }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    const items = (batchData ?? []) as WebhookInboxItem[];
    let succeeded = 0;
    let failed = 0;
    for (const item of items) {
      try {
        await processItem(client, item);
        const { data: completeData } = await client.rpc("server_tx_complete_webhook_inbox_item", {
          p_id: item.id,
          p_lease_token: item.lease_token,
        });
        if ((completeData as { ok?: boolean } | null)?.ok) succeeded++;
      } catch (err) {
        failed++;
        const message = err instanceof Error ? err.message : String(err);
        console.error("process-line-inbox: item processing failed", { id: item.id, message });
        await client.rpc("server_tx_fail_webhook_inbox_item", {
          p_id: item.id,
          p_lease_token: item.lease_token,
          p_error: message.slice(0, 500),
          p_max_attempts: MAX_ATTEMPTS,
          p_retry_delay_seconds: RETRY_DELAY_SECONDS,
        });
      }
    }
    return jsonResponse({ claimed: items.length, succeeded, failed });
  }),
);
