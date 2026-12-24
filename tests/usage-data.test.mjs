import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { homedir } from "node:os";

import { collectUsageData, loadUsageCache, parseSessionBuffer, projectLabelFromCwd, saveUsageCache, TAB_ORDER } from "../usage-extension/data.ts";

// 2026-07-15 is a Wednesday. Week = Mon 13th 00:00 → …, last week = Mon 6th → Sun 12th.
const NOW = new Date(2026, 6, 15, 12, 0, 0);
const TS_TODAY = new Date(2026, 6, 15, 9, 0, 0).getTime();
const TS_THIS_WEEK = new Date(2026, 6, 14, 10, 0, 0).getTime(); // Tuesday this week
const TS_LAST_WEEK = new Date(2026, 6, 10, 10, 0, 0).getTime(); // Friday last week
const TS_MONTH_EDGE_IN = new Date(2026, 6, 1, 0, 0, 0).getTime(); // first instant in July
const TS_MONTH_EDGE_OUT = new Date(2026, 5, 30, 23, 59, 59).getTime(); // one second before July
const TS_OLD = new Date(2026, 5, 1, 10, 0, 0).getTime(); // 1 June — outside the 30-day window
const TS_30D_EDGE_IN = new Date(2026, 5, 16, 0, 0, 0).getTime(); // midnight 29 days before 15 July — first instant inside
const TS_30D_EDGE_OUT = new Date(2026, 5, 15, 23, 59, 59).getTime(); // one second earlier — outside

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "usage-data-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const sessionsDir = join(root, "sessions");
	mkdirSync(sessionsDir, { recursive: true });
	return { root, sessionsDir, cachePath: join(root, "cache.json") };
}

function sessionLine(id, ts, cwd = "/tmp") {
	return JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(ts).toISOString(), cwd });
}

function usage({ cost = 1, input = 100, output = 50, cacheRead = 0, cacheWrite = 0, reasoning = 0 } = {}) {
	return { input, output, cacheRead, cacheWrite, reasoning, cost: { total: cost } };
}

function assistantLine({ ts, provider = "anthropic", model = "claude-fable-5", cost = 1, input = 100, output = 50, cacheRead = 0, cacheWrite = 0, reasoning = 0 }) {
	return JSON.stringify({
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "hi" }],
			provider,
			model,
			usage: usage({ cost, input, output, cacheRead, cacheWrite, reasoning }),
			timestamp: ts,
		},
	});
}

function toolResultLine({ id = "tool1", ts, ...usageValues }) {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "nested_llm",
			content: [{ type: "text", text: "done" }],
			usage: usage(usageValues),
			isError: false,
			timestamp: ts,
		},
	});
}

function childUsage(values = {}) {
	const persisted = usage(values);
	return { ...persisted, cost: persisted.cost.total, turns: 1 };
}

function nestedToolResultLine({ id = "nested1", ts, runId = "run-a", reported = null, children = [], content = "done" }) {
	return JSON.stringify({
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "subagent",
			content: [{ type: "text", text: content }],
			details: {
				mode: children.length > 1 ? "parallel" : "single",
				runId,
				results: children.map((child, index) => ({
					agent: `agent-${index}`,
					task: "test",
					exitCode: 0,
					...(child.messages ? { messages: child.messages } : {}),
					usage: childUsage(child),
					...(child.sessionFile ? { sessionFile: child.sessionFile } : {}),
				})),
			},
			...(reported ? { usage: usage(reported) } : {}),
			isError: false,
			timestamp: ts,
		},
	});
}

function compactionLine({ id = "compact1", ts, ...usageValues }) {
	return JSON.stringify({
		type: "compaction",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		summary: "summary",
		firstKeptEntryId: "kept",
		tokensBefore: 1000,
		usage: usage(usageValues),
	});
}

function contextEditLine({ id = "edit1", targetId = "m1", replacement = null, spaced = false } = {}) {
	const entry = { type: "context_edit", id, parentId: targetId, targetId, replacement };
	return spaced ? JSON.stringify(entry, null, 1).replaceAll("\n", "") : JSON.stringify(entry);
}

function branchSummaryLine({ id = "branch1", ts, ...usageValues }) {
	return JSON.stringify({
		type: "branch_summary",
		id,
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		fromId: "old-leaf",
		summary: "branch summary",
		usage: usage(usageValues),
	});
}

function usageEntryLine({ id = "usage1", ts, kind = "subagent", provider = "openai-codex", model = "gpt-6.3-astra", note, spaced = false, ...usageValues }) {
	const entry = { type: "usage", id, parentId: null, timestamp: new Date(ts).toISOString(), kind, provider, model, usage: usage(usageValues), ...(note ? { note } : {}) };
	return spaced ? JSON.stringify(entry).replace('"type":"usage"', '"type": "usage"') : JSON.stringify(entry);
}

function thinkingLine(level, ts) {
	return JSON.stringify({ type: "thinking_level_change", id: "t1", timestamp: new Date(ts).toISOString(), thinkingLevel: level });
}

function userLine(ts, text = "hello") {
	return JSON.stringify({
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: new Date(ts).toISOString(),
		message: { role: "user", content: [{ type: "text", text }] },
	});
}

// =============================================================================
// parseSessionBuffer
// =============================================================================

test("parseSessionBuffer extracts session id and assistant messages from compact JSONL", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		userLine(TS_TODAY),
		assistantLine({ ts: TS_TODAY, cost: 2.5, input: 10, output: 20, cacheRead: 30, cacheWrite: 40 }),
		'{"type":"message","id":"t","message":{"role":"toolResult","content":[{"type":"text","text":"big blob"}]}}',
		"not json at all {{{",
		assistantLine({ ts: TS_TODAY + 1000, cost: 1 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.equal(parsed.sessionId, "s1");
	assert.equal(parsed.messages.length, 2);
	assert.deepEqual(parsed.messages[0], {
		provider: "anthropic",
		model: "claude-fable-5",
		thinkingLevel: "",
		source: "assistant",
		sourceId: "",
		cost: 2.5,
		input: 10,
		output: 20,
		cacheRead: 30,
		cacheWrite: 40,
		reasoning: 0,
		timestamp: TS_TODAY,
		afterContextChange: false,
	});
	assert.equal(parsed.cwd, "/tmp");
});

test("parseSessionBuffer extracts Pi 0.81 tool and summary usage without consuming compaction state", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		assistantLine({ ts: TS_TODAY, cost: 1 }),
		toolResultLine({ id: "tool-usage", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1 }),
		compactionLine({ id: "compact-usage", ts: TS_TODAY + 2000, cost: 3, input: 30, output: 3 }),
		// Python-style spacing exercises the branch-summary pre-filter variant.
		`{"type": "branch_summary", "id": "branch-usage", "timestamp": "${new Date(TS_TODAY + 3000).toISOString()}", "fromId": "old", "summary": "branch", "usage": ${JSON.stringify(usage({ cost: 4, input: 40, output: 4 }))}}`,
		assistantLine({ ts: TS_TODAY + 4000, cost: 5 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.equal(parsed.messages.length, 4);
	assert.deepEqual(parsed.messages.map((m) => m.source), ["assistant", "auxiliary", "auxiliary", "assistant"]);
	assert.deepEqual(parsed.messages.map((m) => m.cost), [1, 3, 4, 5]);
	assert.deepEqual(parsed.messages.slice(1, 3).map((m) => [m.provider, m.model, m.thinkingLevel]), [
		["Tools", "summaries", "Tools/summaries"],
		["Tools", "summaries", "Tools/summaries"],
	]);
	assert.deepEqual(parsed.messages.slice(1, 3).map((m) => m.sourceId), ["compact-usage", "branch-usage"]);
	assert.equal(parsed.toolUsages.length, 1);
	assert.equal(parsed.toolUsages[0].sourceId, "tool-usage");
	assert.equal(parsed.toolUsages[0].reportedUsage.cost, 2);
	assert.equal(parsed.toolUsages[0].reportedUsage.reasoning, 1);
	assert.equal(parsed.toolUsages[0].timestamp, TS_TODAY + 1000);
	assert.equal(parsed.messages[3].afterContextChange, true, "auxiliary entries must not clear the pending context change");
});

test("parseSessionBuffer flags the first assistant message after compact and spaced context changes", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		assistantLine({ ts: TS_TODAY, cost: 1 }),
		'{"type":"compaction","id":"c1","summary":"..."}',
		assistantLine({ ts: TS_TODAY + 1000, cost: 2 }),
		assistantLine({ ts: TS_TODAY + 2000, cost: 3 }),
		'{"type": "compaction", "id": "c2", "summary": "..."}',
		assistantLine({ ts: TS_TODAY + 3000, cost: 4 }),
		contextEditLine(),
		assistantLine({ ts: TS_TODAY + 4000, cost: 5 }),
		assistantLine({ ts: TS_TODAY + 5000, cost: 6 }),
		contextEditLine({ id: "edit2", spaced: true }),
		assistantLine({ ts: TS_TODAY + 6000, cost: 7 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.deepEqual(
		parsed.messages.map((message) => message.afterContextChange),
		[false, true, false, true, true, false, true],
	);
});

test("parseSessionBuffer attributes thinking levels by replaying change entries", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		thinkingLine("high", TS_TODAY),
		assistantLine({ ts: TS_TODAY, cost: 1 }),
		thinkingLine("xhigh", TS_TODAY + 1000),
		assistantLine({ ts: TS_TODAY + 2000, cost: 2, reasoning: 55 }),
		assistantLine({ ts: TS_TODAY + 3000, cost: 3 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.deepEqual(
		parsed.messages.map((m) => m.thinkingLevel),
		["high", "xhigh", "xhigh"]
	);
	assert.equal(parsed.messages[1].reasoning, 55);
});

test("parseSessionBuffer handles spaced thinking_level_change entries and messages before any change", async () => {
	const iso = new Date(TS_TODAY).toISOString();
	const content = [
		sessionLine("s1", TS_TODAY),
		assistantLine({ ts: TS_TODAY, cost: 1 }), // before any change → unknown ("")
		`{"type": "thinking_level_change", "id": "t", "timestamp": "${iso}", "thinkingLevel": "medium"}`,
		assistantLine({ ts: TS_TODAY + 1000, cost: 2 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.deepEqual(
		parsed.messages.map((m) => m.thinkingLevel),
		["", "medium"]
	);
});

test("parseSessionBuffer handles Python-style spaced JSON", async () => {
	const content = [
		`{"type": "session", "version": 3, "id": "spaced", "timestamp": "${new Date(TS_TODAY).toISOString()}"}`,
		`{"type": "message", "id": "a", "timestamp": "${new Date(TS_TODAY).toISOString()}", "message": {"role": "assistant", "provider": "openai", "model": "gpt-5.6-sol", "usage": {"input": 5, "output": 6, "cacheRead": 0, "cacheWrite": 0, "cost": {"total": 0.5}}, "timestamp": ${TS_TODAY}}}`,
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.equal(parsed.sessionId, "spaced");
	assert.equal(parsed.messages.length, 1);
	assert.equal(parsed.messages[0].provider, "openai");
	assert.equal(parsed.messages[0].cost, 0.5);
});

test("parseSessionBuffer ignores pre-filter false positives and messages without usage", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		// User message quoting the assistant pattern verbatim — pre-filter hits, JSON gate rejects.
		userLine(TS_TODAY, 'observed "role":"assistant" and "type":"session" in a log'),
		// Assistant message without usage data — excluded.
		'{"type":"message","id":"n","message":{"role":"assistant","provider":"p","model":"m","content":[]}}',
		// Tool result without usage, and an explicitly empty Usage object — excluded.
		'{"type":"message","id":"t0","message":{"role":"toolResult","toolName":"x","content":[]}}',
		'{"type":"message","id":"t1","message":{"role":"toolResult","toolName":"x","content":[],"usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"cost":{"total":0}}}}',
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.equal(parsed.sessionId, "s1");
	assert.equal(parsed.messages.length, 0);
});

test("parseSessionBuffer falls back to the entry timestamp when the message has none", async () => {
	const iso = new Date(TS_TODAY).toISOString();
	const content = [
		sessionLine("s1", TS_TODAY),
		`{"type":"message","id":"a","timestamp":"${iso}","message":{"role":"assistant","provider":"p","model":"m","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"cost":{"total":0.1}}}}`,
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.equal(parsed.messages[0].timestamp, TS_TODAY);
});

test("parseSessionBuffer returns empty session id when there is no header", async () => {
	const parsed = await parseSessionBuffer(Buffer.from(assistantLine({ ts: TS_TODAY }), "utf8"));
	assert.equal(parsed.sessionId, "");
	assert.equal(parsed.messages.length, 1);
});

// =============================================================================
// collectUsageData — aggregation
// =============================================================================

test("collectUsageData aggregates periods, providers, and dedupes branched history", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	mkdirSync(join(sessionsDir, "proj-a"), { recursive: true });

	// File A: one message today, one last week.
	writeFileSync(
		join(sessionsDir, "proj-a", "a.jsonl"),
		[
			sessionLine("s1", TS_LAST_WEEK),
			assistantLine({ ts: TS_LAST_WEEK, cost: 1, input: 100, output: 50 }),
			assistantLine({ ts: TS_TODAY, cost: 2, input: 200, output: 100, cacheWrite: 10 }),
		].join("\n") + "\n"
	);

	// File B: a branched session that copied A's last-week message (same ts + token
	// totals → deduped) plus one unique message earlier this week.
	writeFileSync(
		join(sessionsDir, "proj-a", "b.jsonl"),
		[
			sessionLine("s2", TS_LAST_WEEK),
			assistantLine({ ts: TS_LAST_WEEK, cost: 1, input: 100, output: 50 }),
			assistantLine({ ts: TS_THIS_WEEK, cost: 4, input: 50, output: 25, provider: "openai", model: "gpt-5.6-sol" }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.ok(data);

	// Hourly buckets and bounds power the graph view.
	assert.equal(data.bounds.nowMs, NOW.getTime());
	const hourMs = 3_600_000;
	const todayHour = Math.floor(TS_TODAY / hourMs) * hourMs;
	const todayBucket = data.hourly.get(todayHour);
	assert.ok(todayBucket, "expected an hourly bucket for the today message");
	const todayCell = todayBucket.get("anthropic\u0000claude-fable-5\u0000");
	assert.equal(todayCell.cost, 2);
	assert.equal(todayCell.messages, 1);

	// All time: 3 unique messages (the copy was deduped), 2 session files.
	assert.equal(data.allTime.totals.messages, 3);
	assert.equal(data.allTime.totals.sessions, 2);
	assert.equal(data.allTime.totals.cost, 7);
	// tokens.total = input + output + cacheWrite
	assert.equal(data.allTime.totals.tokens.total, 150 + 310 + 75);

	// Periods.
	assert.equal(data.today.totals.messages, 1);
	assert.equal(data.today.totals.cost, 2);
	assert.equal(data.thisWeek.totals.messages, 2); // today + Tuesday
	assert.equal(data.lastWeek.totals.messages, 1);
	assert.equal(data.lastWeek.totals.cost, 1);
	// All three unique messages fall inside the rolling 30-day window.
	assert.equal(data.last30Days.totals.messages, 3);
	assert.equal(data.last30Days.totals.cost, 7);
	assert.equal(data.last30Days.totals.sessions, 2);

	// Provider breakdown.
	const anthropic = data.allTime.providers.get("anthropic");
	const openai = data.allTime.providers.get("openai");
	assert.equal(anthropic.messages, 2);
	assert.equal(anthropic.cost, 3);
	assert.equal(anthropic.models.get("claude-fable-5").messages, 2);
	assert.equal(openai.messages, 1);
	assert.equal(openai.cost, 4);
});

test("collectUsageData includes tool and summary usage without inflating assistant message counts", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "auxiliary.jsonl"),
		[
			sessionLine("s1", TS_TODAY, "/projects/auxiliary"),
			assistantLine({ ts: TS_TODAY, cost: 1, input: 10, output: 1, reasoning: 1 }),
			toolResultLine({ id: "tool-a", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 2 }),
			compactionLine({ id: "compact-a", ts: TS_TODAY + 2000, cost: 3, input: 30, output: 3 }),
			branchSummaryLine({ id: "branch-a", ts: TS_TODAY + 3000, cost: 4, input: 40, output: 4 }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.ok(data);
	assert.equal(data.today.totals.cost, 10);
	assert.equal(data.today.totals.messages, 1, "Msgs remains an assistant-message count");
	assert.equal(data.today.totals.sessions, 1);
	assert.equal(data.today.totals.tokens.total, 11 + 26 + 33 + 44);
	assert.equal(data.today.totals.tokens.cacheRead, 3);

	const auxiliary = data.today.providers.get("Tools");
	assert.ok(auxiliary);
	assert.equal(auxiliary.cost, 9);
	assert.equal(auxiliary.messages, 0);
	assert.equal(auxiliary.sessions.size, 1);
	assert.equal(auxiliary.models.get("summaries").cost, 9);
	assert.equal(auxiliary.models.get("summaries").messages, 0);

	const hourMs = 3_600_000;
	const bucket = data.hourly.get(Math.floor(TS_TODAY / hourMs) * hourMs);
	const auxiliaryCell = bucket.get("Tools\u0000summaries\u0000Tools/summaries");
	assert.equal(auxiliaryCell.cost, 9);
	assert.equal(auxiliaryCell.messages, 0);
	assert.equal(auxiliaryCell.reasoning, 2);

	const overhead = findInsight(data, "today", /recorded outside assistant messages/);
	assert.ok(overhead);
	assert.equal(overhead.kind, "structure");
	assert.equal(overhead.stat, "90%");
});

test("collectUsageData suppresses canonical tool usage already present in a linked child session", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const parentPath = join(sessionsDir, "parent.jsonl");
	const childPath = join(sessionsDir, "parent", "run-a", "run-0", "session.jsonl");
	mkdirSync(join(childPath, ".."), { recursive: true });
	writeFileSync(
		childPath,
		[sessionLine("child", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 3, input: 30, output: 3, cacheRead: 4 })].join("\n") + "\n"
	);
	writeFileSync(
		parentPath,
		[
			sessionLine("parent", TS_TODAY),
			nestedToolResultLine({
				id: "reported-child",
				ts: TS_TODAY + 2000,
				reported: { cost: 3, input: 30, output: 3, cacheRead: 4 },
				children: [{
					cost: 3,
					input: 30,
					output: 3,
					cacheRead: 4,
					sessionFile: childPath,
					// Old pi-subagents records retained messages before direct child usage.
					// The large-line parser must skip this nested usage rather than select it.
					messages: [{ role: "assistant", usage: usage({ cost: 99, input: 99, output: 99 }) }],
				}],
				content: "x".repeat(70 * 1024), // exercise the allocation-safe large-line parser
			}),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 3);
	assert.equal(data.today.totals.messages, 1);
	assert.equal(data.today.totals.sessions, 1, "the empty parent must not become a second contributing session");
	assert.equal(data.today.providers.has("Tools"), false);
});

test("collectUsageData counts the full aggregate when any child session is missing", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const parentPath = join(sessionsDir, "mixed.jsonl");
	const childPath = join(sessionsDir, "mixed", "run-a", "run-0", "session.jsonl");
	mkdirSync(join(childPath, ".."), { recursive: true });
	writeFileSync(
		childPath,
		[sessionLine("child", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2, reasoning: 2 })].join("\n") + "\n"
	);
	writeFileSync(
		parentPath,
		[
			sessionLine("parent", TS_TODAY),
			nestedToolResultLine({
				id: "mixed-children",
				ts: TS_TODAY + 2000,
				reported: { cost: 5, input: 50, output: 5, reasoning: 5 },
				children: [
					{ cost: 2, input: 20, output: 2, reasoning: 2 }, // resolved through the standard derived path
					{ cost: 3, input: 30, output: 3, reasoning: 3, sessionFile: join(sessionsDir, "missing.jsonl") },
				],
			}),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	// One child is missing, so the $5 aggregate is counted whole next to the
	// scanned $2 child — a deliberate small overcount instead of residual math.
	assert.equal(data.today.totals.cost, 7);
	assert.equal(data.today.totals.messages, 1);
	assert.equal(data.today.providers.get("anthropic").cost, 2);
	assert.equal(data.today.providers.get("Tools").cost, 5);
	assert.equal(data.today.providers.get("Tools").models.get("summaries").cost, 5);
});

test("collectUsageData backfills legacy nested usage only when no scanned child session represents it", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const parentPath = join(sessionsDir, "legacy.jsonl");
	const childPath = join(sessionsDir, "legacy", "run-a", "run-0", "session.jsonl");
	mkdirSync(join(childPath, ".."), { recursive: true });
	writeFileSync(
		childPath,
		[
			sessionLine("child", TS_TODAY),
			assistantLine({ ts: TS_TODAY + 1000, cost: 7, input: 70, output: 7 }),
			assistantLine({ ts: TS_TODAY + 2000, cost: 2, input: 20, output: 2 }),
			assistantLine({ ts: TS_TODAY + 3000, cost: 8, input: 80, output: 8 }),
		].join("\n") + "\n"
	);
	writeFileSync(
		parentPath,
		[
			sessionLine("parent", TS_TODAY),
			nestedToolResultLine({
				id: "legacy-children",
				ts: TS_TODAY + 4000,
				children: [
					{ cost: 2, input: 20, output: 2 }, // exact middle span in the derived child session
					{ cost: 3, input: 30, output: 3, sessionFile: join(sessionsDir, "gone.jsonl") },
				],
			}),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 20, "$17 in the child session plus only the missing $3 legacy result");
	assert.equal(data.today.totals.messages, 3);
	assert.equal(data.today.providers.get("Tools").cost, 3);
});

test("collectUsageData trusts scanned child sessions over their reported usage", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const childPath = join(sessionsDir, "exact-child.jsonl");
	writeFileSync(
		childPath,
		[sessionLine("child", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2 })].join("\n") + "\n"
	);
	writeFileSync(
		join(sessionsDir, "parent.jsonl"),
		[
			sessionLine("parent", TS_TODAY),
			nestedToolResultLine({
				id: "near-not-exact",
				ts: TS_TODAY + 2000,
				children: [{ cost: 2.000001, input: 20, output: 2, sessionFile: childPath }],
			}),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	// The child session file exists, so it is the record — the reported child
	// usage is skipped even though rounding noise makes the vectors differ.
	assert.equal(data.today.totals.cost, 2);
	assert.equal(data.today.providers.has("Tools"), false);
});

test("collectUsageData dedupes copied legacy child reports by parent entry id", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const copied = nestedToolResultLine({
		id: "copied-legacy",
		ts: TS_TODAY,
		children: [{ cost: 3, input: 30, output: 3, sessionFile: join(sessionsDir, "missing.jsonl") }],
	});
	writeFileSync(join(sessionsDir, "a.jsonl"), [sessionLine("s1", TS_TODAY), copied].join("\n") + "\n");
	writeFileSync(join(sessionsDir, "b.jsonl"), [sessionLine("s2", TS_TODAY), copied].join("\n") + "\n");

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 3);
	assert.equal(data.today.totals.messages, 0);
	assert.equal(data.today.providers.get("Tools").cost, 3);
});

test("collectUsageData suppresses copied tool reports when any copy resolves its children", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const childPath = join(sessionsDir, "child.jsonl");
	writeFileSync(
		childPath,
		[sessionLine("child", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 3, input: 30, output: 3 })].join("\n") + "\n"
	);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[
			sessionLine("a", TS_TODAY),
			nestedToolResultLine({
				id: "copied-linked",
				ts: TS_TODAY + 2000,
				reported: { cost: 3, input: 30, output: 3 },
				children: [{ cost: 3, input: 30, output: 3, sessionFile: join(sessionsDir, "missing.jsonl") }],
			}),
		].join("\n") + "\n"
	);
	writeFileSync(
		join(sessionsDir, "b.jsonl"),
		[
			sessionLine("b", TS_TODAY),
			nestedToolResultLine({
				id: "copied-linked",
				ts: TS_TODAY + 2000,
				reported: { cost: 3, input: 30, output: 3 },
				children: [{ cost: 3, input: 30, output: 3, sessionFile: childPath }],
			}),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 3);
	assert.equal(data.today.totals.messages, 1);
	assert.equal(data.today.providers.has("Tools"), false);
});

test("collectUsageData dedupes copied auxiliary entries by id without collapsing parallel peers", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const copied = toolResultLine({ id: "copied-tool", ts: TS_TODAY, cost: 2, input: 20, output: 2 });
	const parallel = toolResultLine({ id: "parallel-tool", ts: TS_TODAY, cost: 2, input: 20, output: 2 });
	writeFileSync(join(sessionsDir, "a.jsonl"), [sessionLine("s1", TS_TODAY), copied].join("\n") + "\n");
	writeFileSync(join(sessionsDir, "b.jsonl"), [sessionLine("s2", TS_TODAY), copied, parallel].join("\n") + "\n");

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 4, "one copied entry plus one distinct parallel entry");
	assert.equal(data.today.totals.messages, 0);
	assert.equal(data.today.totals.sessions, 2);
	assert.equal(data.today.providers.get("Tools").models.get("summaries").cost, 4);
	assert.equal(findInsight(data, "today", /recorded outside assistant messages/).stat, "100%");
});

test("parseSessionBuffer attributes Pi usage entries to their model without consuming context changes", async () => {
	const content = [
		sessionLine("s1", TS_TODAY),
		compactionLine({ id: "compact-usage", ts: TS_TODAY, cost: 1 }),
		usageEntryLine({ id: "sub-usage", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1, note: "forge_subagent global:inspector" }),
		usageEntryLine({ id: "warm-usage", ts: TS_TODAY + 2000, kind: "cache_warm", provider: "anthropic", model: "claude-fable-5", cost: 3, input: 0, output: 0, cacheRead: 30, spaced: true }),
		usageEntryLine({ id: "unattributed", ts: TS_TODAY + 3000, provider: "", cost: 4, input: 40, output: 4 }),
		assistantLine({ ts: TS_TODAY + 4000, cost: 5 }),
	].join("\n");

	const parsed = await parseSessionBuffer(Buffer.from(content, "utf8"));
	assert.deepEqual(parsed.messages.map((m) => m.source), ["auxiliary", "auxiliary", "auxiliary", "auxiliary", "assistant"]);
	assert.deepEqual(parsed.messages.map((m) => m.cost), [1, 2, 3, 4, 5]);
	assert.deepEqual(parsed.messages.slice(1, 4).map((m) => [m.provider, m.model, m.thinkingLevel, m.sourceId]), [
		["openai-codex", "gpt-6.3-astra", "", "sub-usage"],
		["anthropic", "claude-fable-5", "", "warm-usage"],
		["Tools", "summaries", "Tools/summaries", "unattributed"],
	]);
	assert.equal(parsed.messages[1].reasoning, 1);
	assert.equal(parsed.messages[1].timestamp, TS_TODAY + 1000);
	assert.equal(parsed.messages[4].afterContextChange, true, "usage entries must not clear the pending context change");
});

test("collectUsageData counts Pi usage entries under their model without inflating messages, deduping forked copies", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const copied = usageEntryLine({ id: "sub-a", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2 });
	const warm = usageEntryLine({ id: "warm-a", ts: TS_TODAY + 2000, kind: "cache_warm", provider: "anthropic", model: "claude-opus-5-5", cost: 3, input: 0, output: 0, cacheRead: 30 });
	writeFileSync(join(sessionsDir, "a.jsonl"), [sessionLine("s1", TS_TODAY, "/projects/sub"), assistantLine({ ts: TS_TODAY, cost: 1, input: 10, output: 1 }), copied, warm].join("\n") + "\n");
	writeFileSync(join(sessionsDir, "b.jsonl"), [sessionLine("s2", TS_TODAY, "/projects/sub"), copied, usageEntryLine({ id: "sub-b", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2 })].join("\n") + "\n");

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.ok(data);
	assert.equal(data.today.totals.cost, 1 + 2 + 2 + 3, "one copied entry plus one distinct entry and the warm-up");
	assert.equal(data.today.totals.messages, 1, "Msgs remains an assistant-message count");
	assert.equal(data.today.totals.tokens.cacheRead, 30);
	const model = data.today.providers.get("openai-codex")?.models.get("gpt-6.3-astra");
	assert.ok(model);
	assert.equal(model.cost, 4);
	assert.equal(model.messages, 0);
	assert.equal(model.tokens.input, 40);
	assert.equal(model.tokens.output, 4);
	const warmModel = data.today.providers.get("anthropic")?.models.get("claude-opus-5-5");
	assert.equal(warmModel.cost, 3);
	assert.equal(warmModel.tokens.cacheRead, 30);
	assert.equal(data.today.providers.get("Tools"), undefined, "attributed entries are not lumped into Tools/summaries");

	const hourMs = 3_600_000;
	const bucket = data.hourly.get(Math.floor(TS_TODAY / hourMs) * hourMs);
	const subCell = bucket.get("openai-codex\u0000gpt-6.3-astra\u0000");
	assert.equal(subCell.cost, 4); assert.equal(subCell.messages, 0); assert.equal(subCell.input, 40);
	const warmCell = bucket.get("anthropic\u0000claude-opus-5-5\u0000");
	assert.equal(warmCell.cacheRead, 30); assert.equal(warmCell.messages, 0);

	const progress = [];
	const again = await collectUsageData({ sessionsDir, cachePath, now: NOW, onProgress: (p) => progress.push(p) });
	assert.ok(progress.every((p) => p.filesToParse === 0), "second read comes from the cache");
	assert.equal(again.today.providers.get("openai-codex").models.get("gpt-6.3-astra").cost, 4, "cached parse keeps the attribution");
	assert.equal(again.today.providers.get("anthropic").models.get("claude-opus-5-5").tokens.cacheRead, 30);
});

test("collectUsageData rescans files cached by v6, which predates usage entries", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const file = join(sessionsDir, "a.jsonl");
	writeFileSync(file, [sessionLine("s1", TS_TODAY), usageEntryLine({ id: "sub-a", ts: TS_TODAY + 1000, cost: 2, input: 20, output: 2 })].join("\n") + "\n");
	const { size, mtimeMs } = statSync(file);
	// A v6 cache that matches the file exactly but holds no usage-entry messages.
	writeFileSync(cachePath, JSON.stringify({ version: 6, names: [], files: { [file]: { size, mtimeMs, sessionId: "s1", cwd: "/tmp", messages: [], toolUsages: [] } } }));
	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 2);
	assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).version, 7);
});

test("This Month is ordered between Last Week and Last 30 Days", () => {
	assert.deepEqual(TAB_ORDER, ["today", "thisWeek", "lastWeek", "thisMonth", "last30Days", "allTime"]);
});

test("collectUsageData buckets This Month from local midnight on the first", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "month.jsonl"),
		[
			sessionLine("s-month", TS_MONTH_EDGE_OUT),
			assistantLine({ ts: TS_MONTH_EDGE_OUT, cost: 1 }), // previous month
			assistantLine({ ts: TS_MONTH_EDGE_IN, cost: 2 }), // first instant of current month
			assistantLine({ ts: TS_TODAY, cost: 3 }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.thisMonth.totals.messages, 2);
	assert.equal(data.thisMonth.totals.cost, 5);
	assert.equal(data.thisMonth.totals.sessions, 1);
	assert.equal(data.allTime.totals.messages, 3);
});

test("collectUsageData buckets the rolling 30-day window from midnight 29 days back", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[
			sessionLine("s1", TS_OLD),
			assistantLine({ ts: TS_30D_EDGE_OUT, cost: 1 }), // outside — allTime only
			assistantLine({ ts: TS_30D_EDGE_IN, cost: 2 }), // first instant inside the window
			assistantLine({ ts: TS_LAST_WEEK, cost: 4 }), // last week is also within 30 days
			assistantLine({ ts: TS_TODAY, cost: 8 }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.allTime.totals.messages, 4);
	assert.equal(data.last30Days.totals.messages, 3);
	assert.equal(data.last30Days.totals.cost, 14);
	assert.equal(data.last30Days.totals.sessions, 1);
	// The 30-day window overlaps but does not replace the week buckets.
	assert.equal(data.lastWeek.totals.cost, 4);
	assert.equal(data.today.totals.cost, 8);
});

test("collectUsageData ignores files without a session header", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(join(sessionsDir, "headerless.jsonl"), assistantLine({ ts: TS_TODAY, cost: 5 }) + "\n");
	writeFileSync(
		join(sessionsDir, "normal.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY + 5000, cost: 1 })].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.allTime.totals.messages, 1);
	assert.equal(data.allTime.totals.cost, 1);
});

test("collectUsageData returns null when aborted", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY })].join("\n") + "\n"
	);
	const controller = new AbortController();
	controller.abort();
	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW, signal: controller.signal });
	assert.equal(data, null);
});

// =============================================================================
// collectUsageData — caching
// =============================================================================

test("collectUsageData reuses the cache for unchanged files and invalidates on change", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const filePath = join(sessionsDir, "a.jsonl");
	writeFileSync(
		filePath,
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 1 })].join("\n") + "\n"
	);

	const first = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(first.allTime.totals.cost, 1);
	assert.ok(existsSync(cachePath));

	// Poison the cached cost. If the next run serves from cache (no reparse),
	// the poisoned value shows up in the totals.
	const cacheJson = JSON.parse(readFileSync(cachePath, "utf8"));
	cacheJson.files[filePath].messages[0][2] = 999;
	writeFileSync(cachePath, JSON.stringify(cacheJson));

	const second = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(second.allTime.totals.cost, 999, "unchanged file should be served from cache");

	// Appending to the file changes its size → cache entry invalidated → reparse.
	appendFileSync(filePath, assistantLine({ ts: TS_TODAY + 60_000, cost: 2 }) + "\n");
	const third = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(third.allTime.totals.cost, 3, "changed file should be reparsed from disk");
	assert.equal(third.allTime.totals.messages, 2);

	// And the reparse refreshed the cache: poison is gone.
	const refreshed = JSON.parse(readFileSync(cachePath, "utf8"));
	assert.equal(refreshed.files[filePath].messages[0][2], 1);
});

test("collectUsageData evicts cache entries for deleted files", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const keepPath = join(sessionsDir, "keep.jsonl");
	const dropPath = join(sessionsDir, "drop.jsonl");
	writeFileSync(keepPath, [sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 1 })].join("\n") + "\n");
	writeFileSync(
		dropPath,
		[sessionLine("s2", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 10 })].join("\n") + "\n"
	);

	const first = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(first.allTime.totals.cost, 11);

	rmSync(dropPath);
	const second = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(second.allTime.totals.cost, 1);

	const cacheJson = JSON.parse(readFileSync(cachePath, "utf8"));
	assert.ok(cacheJson.files[keepPath]);
	assert.equal(cacheJson.files[dropPath], undefined);
});

test("collectUsageData survives a corrupt cache file", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 1 })].join("\n") + "\n"
	);
	writeFileSync(cachePath, "definitely not json {");

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.allTime.totals.cost, 1);

	// Cache was rebuilt.
	const cacheJson = JSON.parse(readFileSync(cachePath, "utf8"));
	assert.equal(cacheJson.version, 7);
});

test("collectUsageData works with the cache disabled", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 1 })].join("\n") + "\n"
	);
	const data = await collectUsageData({ sessionsDir, cachePath: null, now: NOW });
	assert.equal(data.allTime.totals.cost, 1);
	assert.equal(existsSync(cachePath), false);
});

// =============================================================================
// Cache round-trip
// =============================================================================

test("saveUsageCache/loadUsageCache round-trips file states", async (t) => {
	const { root } = fixture(t);
	const cachePath = join(root, "roundtrip.json");
	const states = new Map([
		[
			"/tmp/a.jsonl",
			{
				size: 123,
				mtimeMs: 456.789,
				parsed: {
					sessionId: "s1",
					cwd: "/home/u/projects/x",
					messages: [
						{ provider: "anthropic", model: "claude-fable-5", thinkingLevel: "xhigh", source: "assistant", sourceId: "", cost: 1.5, input: 10, output: 20, cacheRead: 30, cacheWrite: 40, reasoning: 7, timestamp: TS_TODAY, afterContextChange: true },
						{ provider: "Tools", model: "summaries", thinkingLevel: "Tools/summaries", source: "auxiliary", sourceId: "summary-a", cost: 0.25, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0, timestamp: TS_OLD, afterContextChange: false },
					],
					toolUsages: [
						{
							sourceId: "tool-a",
							timestamp: TS_TODAY,
							reportedUsage: { cost: 2, input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 1 },
							runId: "run-a",
							children: [
								{ resultIndex: 0, sessionFile: "/tmp/child.jsonl", usage: { cost: 2, input: 20, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 0 } },
							],
						},
					],
				},
			},
		],
		["/tmp/empty.jsonl", { size: 1, mtimeMs: 2, parsed: { sessionId: "", cwd: "", messages: [], toolUsages: [] } }],
	]);

	await saveUsageCache(cachePath, states);
	const loaded = await loadUsageCache(cachePath);

	assert.equal(loaded.size, 2);
	const a = loaded.get("/tmp/a.jsonl");
	assert.equal(a.size, 123);
	assert.equal(a.mtimeMs, 456.789);
	assert.equal(a.parsed.sessionId, "s1");
	assert.equal(a.parsed.cwd, "/home/u/projects/x");
	assert.deepEqual(a.parsed.messages, states.get("/tmp/a.jsonl").parsed.messages);
	assert.deepEqual(a.parsed.toolUsages, states.get("/tmp/a.jsonl").parsed.toolUsages);
	assert.equal(loaded.get("/tmp/empty.jsonl").parsed.sessionId, "");
});

test("loadUsageCache rejects wrong versions and malformed entries", async (t) => {
	const { root } = fixture(t);
	const cachePath = join(root, "bad.json");

	writeFileSync(cachePath, JSON.stringify({ version: 999, names: [], files: {} }));
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v1 caches (pre-thinking-level) must be rejected wholesale, forcing a rebuild.
	writeFileSync(
		cachePath,
		JSON.stringify({
			version: 1,
			names: ["p", "m"],
			files: { "/v1.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY]] } },
		})
	);
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v2 caches (pre-cwd/compaction) must be rejected wholesale, forcing a rebuild.
	writeFileSync(
		cachePath,
		JSON.stringify({
			version: 2,
			names: ["p", "m", "high"],
			files: { "/v2.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 5]] } },
		})
	);
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v3 caches predate tool/summary usage and must be rebuilt too.
	writeFileSync(
		cachePath,
		JSON.stringify({
			version: 3,
			names: ["p", "m", "high"],
			files: { "/v3.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 5, 1]] } },
		})
	);
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v4 caches have canonical tool usage but not the child-linkage metadata
	// needed to reconcile recursively scanned sessions.
	writeFileSync(cachePath, JSON.stringify({ version: 4, names: [], files: {} }));
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v5 caches predate intentional context-edit boundaries.
	writeFileSync(cachePath, JSON.stringify({ version: 5, names: [], files: {} }));
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	// v6 caches predate Pi usage entries (cache warming, subagents).
	writeFileSync(cachePath, JSON.stringify({ version: 6, names: [], files: {} }));
	assert.equal((await loadUsageCache(cachePath)).size, 0);

	writeFileSync(
		cachePath,
		JSON.stringify({
			version: 7,
			names: ["p", "m", "high", "entry-a"],
			files: {
				"/ok.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 5, 1, 1, 3]], toolUsages: [] },
				"/bad-tuple.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1]], toolUsages: [] },
				"/bad-name-idx.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[7, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 0, 0, 0, 3]], toolUsages: [] },
				"/bad-level-idx.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 9, 0, 0, 0, 3]], toolUsages: [] },
				"/bad-source.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 0, 0, 7, 3]], toolUsages: [] },
				"/bad-source-id.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 0, 0, 0, 9]], toolUsages: [] },
				"/bad-tool.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [], toolUsages: [[3, TS_TODAY, [1, 2], 3, []]] },
				"/no-cwd.jsonl": { size: 1, mtimeMs: 2, sessionId: "s", messages: [[0, 1, 1, 1, 1, 0, 0, TS_TODAY, 2, 0, 0, 0, 3]], toolUsages: [] },
				"/bad-shape.jsonl": { size: "x", mtimeMs: 2, sessionId: "s", cwd: "/w", messages: [], toolUsages: [] },
			},
		})
	);
	const loaded = await loadUsageCache(cachePath);
	assert.deepEqual([...loaded.keys()], ["/ok.jsonl"]);
	assert.equal(loaded.get("/ok.jsonl").parsed.messages[0].thinkingLevel, "high");
	assert.equal(loaded.get("/ok.jsonl").parsed.messages[0].reasoning, 5);
	assert.equal(loaded.get("/ok.jsonl").parsed.messages[0].afterContextChange, true);
	assert.equal(loaded.get("/ok.jsonl").parsed.messages[0].source, "auxiliary");
	assert.equal(loaded.get("/ok.jsonl").parsed.messages[0].sourceId, "entry-a");
	assert.equal(loaded.get("/ok.jsonl").parsed.cwd, "/w");
});

// =============================================================================
// Insights
// =============================================================================

const findInsight = (data, period, re) => data[period].insights.insights.find((i) => re.test(i.headline));

test("insights classify resume vs model-switch vs prefix misses and exclude compaction", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const SIX_MIN = 6 * 60_000;
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[
			sessionLine("s1", TS_TODAY),
			// Establishes a large previous context.
			assistantLine({ ts: TS_TODAY, cost: 1, input: 1000, cacheRead: 100000 }),
			// Interleaved auxiliary usage must not replace the previous assistant or
			// dilute the percentages for assistant-turn/cache insights.
			toolResultLine({ id: "nested-between-turns", ts: TS_TODAY + 1000, cost: 100, input: 1, output: 1 }),
			// >5min idle, cacheRead ~0 → resume-after-break (TTL) miss.
			assistantLine({ ts: TS_TODAY + SIX_MIN, cost: 10, input: 100000, cacheRead: 0 }),
			// Short gap, cacheRead ~0 → true prefix-change miss.
			assistantLine({ ts: TS_TODAY + SIX_MIN + 10_000, cost: 5, input: 100000, cacheRead: 0 }),
			// Compaction between messages → excluded from prefix accounting.
			'{"type":"compaction","id":"c1"}',
			assistantLine({ ts: TS_TODAY + SIX_MIN + 20_000, cost: 7, input: 100000, cacheRead: 0 }),
			// Short gap but a different model → model-switch miss, not prefix.
			assistantLine({ ts: TS_TODAY + SIX_MIN + 30_000, cost: 60, input: 100000, cacheRead: 0, model: "gpt-5.6-sol" }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	const ttl = findInsight(data, "today", /resuming conversations after a break/);
	assert.ok(ttl, "resume alarm fires");
	assert.equal(ttl.kind, "alarm");
	assert.equal(ttl.stat, "$10.00");
	assert.match(ttl.headline, /12% of assistant-message cost/);
	const prefix = findInsight(data, "today", /re-sending conversations mid-session/);
	assert.ok(prefix, "prefix alarm fires");
	assert.equal(prefix.stat, "$5.00", "compaction- and switch-adjacent misses are excluded from prefix cost");
	assert.match(prefix.headline, /6\.0% of assistant-message cost/);
	const sw = findInsight(data, "today", /switching models mid-conversation/);
	assert.ok(sw, "model-switch alarm fires");
	assert.equal(sw.stat, "$60.00");
	assert.match(sw.headline, /72% of assistant-message cost/);
});

test("insights exclude intentional context-edit cache misses and resume classification afterward", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "context-edit.jsonl"),
		[
			sessionLine("s1", TS_TODAY),
			assistantLine({ ts: TS_TODAY, cost: 1, input: 1000, cacheRead: 100000 }),
			contextEditLine({ replacement: { content: "Use the corrected context." } }),
			assistantLine({ ts: TS_TODAY + 10_000, cost: 10, input: 100000, cacheRead: 0 }),
			assistantLine({ ts: TS_TODAY + 20_000, cost: 5, input: 100000, cacheRead: 0 }),
		].join("\n") + "\n",
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	const prefix = findInsight(data, "today", /re-sending conversations mid-session/);
	assert.ok(prefix, "the later unexplained miss still fires");
	assert.equal(prefix.stat, "$5.00", "the context-edit-adjacent $10 miss is intentional");
});

test("pi test providers are excluded from all stats", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[
			sessionLine("s1", TS_TODAY),
			assistantLine({ ts: TS_TODAY, cost: 2 }),
			assistantLine({ ts: TS_TODAY + 1000, cost: 99, provider: "faux-provider", model: "faux" }),
			assistantLine({ ts: TS_TODAY + 2000, cost: 99, provider: "fake-provider", model: "fake" }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	assert.equal(data.today.totals.cost, 2, "test-provider cost is excluded");
	assert.equal(data.today.totals.messages, 1, "test-provider messages are excluded");
	assert.ok(!data.today.providers.has("faux-provider"));
	assert.ok(!data.today.providers.has("fake-provider"));
});

test("insights fire upfront and concentration alarms when material", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	for (let i = 0; i < 7; i++) {
		const cost = i < 5 ? 10 : 1; // top-5 sessions dominate
		writeFileSync(
			join(sessionsDir, `s${i}.jsonl`),
			[sessionLine(`s${i}`, TS_TODAY + i), assistantLine({ ts: TS_TODAY + i, cost })].join("\n") + "\n"
		);
	}

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	const upfront = findInsight(data, "today", /opening message of new sessions/);
	assert.ok(upfront, "upfront alarm fires (every message is a session start here)");
	assert.equal(upfront.kind, "alarm");
	assert.equal(upfront.stat, "$52.00");
	assert.match(upfront.headline, /100% of this period/);
	const conc = findInsight(data, "today", /came from just 5 of your 7 sessions/);
	assert.ok(conc, "concentration alarm fires");
	assert.equal(conc.stat, "$50.00"); // top 5 of $52 total
	assert.match(conc.headline, /96% of this period/);
});

test("insights include context tax, project mix, and reasoning share", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const alpha = join(homedir(), "projects/alpha");
	const beta = join(homedir(), "projects/beta/.worktrees/task");
	writeFileSync(
		join(sessionsDir, "alpha.jsonl"),
		[
			sessionLine("sa", TS_TODAY, alpha),
			assistantLine({ ts: TS_TODAY, cost: 6, input: 200000, output: 50 }),
			assistantLine({ ts: TS_TODAY + 1000, cost: 6, input: 200000, output: 50 }),
			// A large auxiliary call contributes to project/total cost but not the
			// assistant-message denominator of the context insight.
			toolResultLine({ id: "alpha-tool", ts: TS_TODAY + 1500, cost: 16, input: 10, output: 1 }),
		].join("\n") + "\n"
	);
	writeFileSync(
		join(sessionsDir, "beta.jsonl"),
		[
			sessionLine("sb", TS_TODAY, beta),
			assistantLine({ ts: TS_TODAY + 2000, cost: 2, input: 1000, output: 100, reasoning: 50 }),
			assistantLine({ ts: TS_TODAY + 3000, cost: 2, input: 1000, output: 100, reasoning: 50 }),
		].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	const ctx = findInsight(data, "today", /≥150k tokens loaded/);
	assert.ok(ctx, "context tax shows");
	assert.equal(ctx.kind, "structure");
	assert.equal(ctx.stat, "75%"); // 12 of 16 assistant-message dollars
	assert.match(ctx.headline, /assistant-message cost/);
	assert.match(ctx.headline, /\$6\.00\/msg vs \$2\.00 under 100k/);
	const proj = findInsight(data, "today", /~\/projects\/alpha/);
	assert.ok(proj, "project mix shows");
	assert.equal(proj.stat, "88%");
	assert.match(proj.headline, /~\/projects\/beta 13%/, "auxiliary cost is included and the worktree collapses");
	const reas = findInsight(data, "today", /hidden reasoning/);
	assert.ok(reas, "reasoning share shows");
	assert.equal(reas.stat, "33%"); // 100 of 300 output tokens
});

test("insights report the burn trend against the prior 4-week pace", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	const TS_20D_AGO = new Date(2026, 5, 25, 10, 0, 0).getTime();
	writeFileSync(
		join(sessionsDir, "now.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 70 })].join("\n") + "\n"
	);
	writeFileSync(
		join(sessionsDir, "old.jsonl"),
		[sessionLine("s2", TS_20D_AGO), assistantLine({ ts: TS_20D_AGO, cost: 40 })].join("\n") + "\n"
	);

	const data = await collectUsageData({ sessionsDir, cachePath, now: NOW });
	const trend = findInsight(data, "allTime", /last 7 days/);
	assert.ok(trend, "trend shows");
	assert.equal(trend.kind, "structure");
	assert.equal(trend.stat, "7.0×"); // $70 vs $40/4 = $10 weekly pace
	assert.match(trend.headline, /\$70\.00.*\$10\.00\/wk/);
	assert.match(trend.advice, /Spending is up/);
	// The same global trend line is present on every period tab.
	assert.ok(findInsight(data, "today", /last 7 days/));
});

// =============================================================================
// Progress reporting
// =============================================================================

test("collectUsageData reports first-run, update, and rebuild progress modes", async (t) => {
	const { sessionsDir, cachePath } = fixture(t);
	writeFileSync(
		join(sessionsDir, "a.jsonl"),
		[sessionLine("s1", TS_TODAY), assistantLine({ ts: TS_TODAY, cost: 1 })].join("\n") + "\n"
	);

	// First run: no cache file exists yet.
	let events = [];
	await collectUsageData({ sessionsDir, cachePath, now: NOW, onProgress: (p) => events.push(p) });
	assert.ok(events.length >= 1);
	assert.equal(events[0].mode, "first-run");
	assert.equal(events[0].filesToParse, 1);
	assert.equal(events[0].sinceMs, null);
	assert.equal(events.at(-1).filesParsed, 1);

	// Warm no-op: nothing to parse.
	events = [];
	await collectUsageData({ sessionsDir, cachePath, now: NOW, onProgress: (p) => events.push(p) });
	assert.equal(events.length, 1);
	assert.equal(events[0].mode, "update");
	assert.equal(events[0].filesToParse, 0);

	// Incremental update: one new file; sinceMs is the newest already-cached mtime.
	writeFileSync(
		join(sessionsDir, "b.jsonl"),
		[sessionLine("s2", TS_TODAY), assistantLine({ ts: TS_TODAY + 1000, cost: 2 })].join("\n") + "\n"
	);
	const cachedMtimes = Object.values(JSON.parse(readFileSync(cachePath, "utf8")).files).map((f) => f.mtimeMs);
	events = [];
	await collectUsageData({ sessionsDir, cachePath, now: NOW, onProgress: (p) => events.push(p) });
	assert.equal(events[0].mode, "update");
	assert.equal(events[0].filesToParse, 1);
	assert.equal(events[0].sinceMs, Math.max(...cachedMtimes));
	assert.equal(events.at(-1).filesParsed, 1);

	// Rebuild: cache file exists but is unusable (e.g. an older format version).
	writeFileSync(cachePath, JSON.stringify({ version: 1, names: [], files: {} }));
	events = [];
	await collectUsageData({ sessionsDir, cachePath, now: NOW, onProgress: (p) => events.push(p) });
	assert.equal(events[0].mode, "rebuild");
	assert.equal(events[0].filesToParse, 2);
	assert.equal(events[0].sinceMs, null);
});

test("projectLabelFromCwd collapses cwds to stable project labels", () => {
	assert.equal(projectLabelFromCwd(""), "(unknown)");
	assert.equal(projectLabelFromCwd(homedir()), "~");
	assert.equal(projectLabelFromCwd(join(homedir(), "projects/foo/sub/dir")), "~/projects/foo");
	assert.equal(projectLabelFromCwd(join(homedir(), "projects/foo/.worktrees/bar/deep")), "~/projects/foo");
	assert.equal(projectLabelFromCwd("/tmp/xyz/abc"), "/tmp/xyz");
	// Home prefixes from other machines/usernames collapse to "~" too.
	assert.equal(projectLabelFromCwd("/Users/olduser/projects/customers/xpo"), "~/projects/customers");
	assert.equal(projectLabelFromCwd("/home/olduser/work"), "~/work");
	assert.equal(projectLabelFromCwd("/Users/olduser"), "~");
	// Windows home dirs collapse to "~" like POSIX ones, whichever user they belong to.
	assert.equal(projectLabelFromCwd("C:\\Users\\rider\\projects\\foo\\sub\\dir"), "~/projects/foo");
	assert.equal(projectLabelFromCwd("C:\\Users\\rider\\projects\\foo\\.worktrees\\bar"), "~/projects/foo");
	assert.equal(projectLabelFromCwd("C:\\Users\\rider"), "~");
	// Outside a home, the drive segment is dropped and separators normalize to "/".
	assert.equal(projectLabelFromCwd("D:\\work\\repo\\sub"), "work/repo");
});

test("loadUsageCache returns empty for a missing cache file", async (t) => {
	const { root } = fixture(t);
	assert.equal((await loadUsageCache(join(root, "nope.json"))).size, 0);
});

test("collectUsageData reads sessions from where Pi keeps them", async (t) => {
	const { root } = fixture(t);
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	const dirs = {
		default: join(agentDir, "sessions"),
		global: join(root, "home", "sessions"),
		project: join(project, "relative"),
		env: join(root, "from-env"),
		flag: join(root, "from-flag"),
	};
	Object.values(dirs).forEach((dir, index) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "s.jsonl"), [sessionLine(`s${index}`, TS_TODAY), assistantLine({ ts: TS_TODAY, cost: index + 1 })].join("\n") + "\n");
	});
	mkdirSync(join(project, ".pi"));

	const { cwd, argv } = { cwd: process.cwd(), argv: process.argv };
	const env = { HOME: join(root, "home"), USERPROFILE: join(root, "home"), PI_CODING_AGENT_DIR: agentDir, PI_CODING_AGENT_SESSION_DIR: undefined };
	const savedEnv = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
	const setEnv = (values) => Object.entries(values).forEach(([key, value]) => (value === undefined ? delete process.env[key] : (process.env[key] = value)));
	t.after(() => {
		process.chdir(cwd);
		process.argv = argv;
		setEnv(savedEnv);
	});
	process.chdir(project);
	setEnv(env);
	const costRead = async () => (await collectUsageData({ cachePath: null, now: NOW })).allTime.totals.cost;

	assert.equal(await costRead(), 1);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
	assert.equal(await costRead(), 2);
	writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: "relative" }));
	assert.equal(await costRead(), 3);
	process.env.PI_CODING_AGENT_SESSION_DIR = dirs.env;
	assert.equal(await costRead(), 4);
	process.argv = [...argv, "--session-dir", dirs.flag];
	assert.equal(await costRead(), 5);
});
