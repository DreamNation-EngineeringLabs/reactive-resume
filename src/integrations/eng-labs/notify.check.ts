// Run: pnpm exec tsx --test src/integrations/eng-labs/notify.check.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	approvalStage,
	buildRevisionNotice,
	isNewApproval,
	isRevisionStatus,
	MAX_NOTICES,
	postResumeNotices,
	postRevisionNotice,
	type ResumeNotice,
	type RevisionNotice,
	shortName,
	shortText,
	uniqueIds,
} from "./notify";

const REQUESTED_AT = new Date("2026-12-08T05:00:00.000Z");

const notice: RevisionNotice = {
	studentUserId: "u_student",
	tenantId: "tenant_kits",
	resumeId: "res_1",
	resumeName: "Software Engineer Resume",
	reviewerName: "Dr. Priya",
	reviewerRole: "FACULTY",
	openCommentCount: 3,
	requestedAt: REQUESTED_AT.toISOString(),
};

const response = (status: number) => new Response("{}", { status });

/** A fetch that answers from a list, one per call, and records what it was sent. */
function fakeFetch(answers: Array<number | Error>) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const impl = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		const answer = answers[calls.length - 1];
		if (answer instanceof Error) throw answer;
		return response(answer ?? 200);
	}) as unknown as typeof fetch;
	return { impl, calls };
}

const noSleep = async () => {};
const options = (fetchImpl: typeof fetch) => ({
	apiUrl: "https://api.example.com/",
	apiKey: "k",
	fetchImpl,
	sleep: noSleep,
});

test("only the two revision statuses send a notice", () => {
	assert.equal(isRevisionStatus("FACULTY_REVISION_REQUESTED"), true);
	assert.equal(isRevisionStatus("PO_REVISION_REQUESTED"), true);
	for (const status of ["FACULTY_VERIFIED", "FINALIZED_BY_FACULTY", "PO_VERIFIED", "APPROVED"]) {
		assert.equal(isRevisionStatus(status), false, status);
	}
});

test("names: trimmed, a fallback when empty, cut to the API's 200 characters", () => {
	assert.equal(shortName("  My Resume ", "x"), "My Resume");
	assert.equal(shortName("", "Your resume"), "Your resume");
	assert.equal(shortName(null, "Your resume"), "Your resume");
	const long = shortName("a".repeat(500), "x");
	assert.equal(long.length, 200);
	assert.ok(long.endsWith("…"));
});

test("notice: the student's Polymath id and college, the reviewer, and the open comment count", () => {
	const built = buildRevisionNotice({
		student: { id: "u_student", tenantId: "tenant_kits" },
		reviewer: { id: "u_po", name: "Ms. Rao", isPlacementOfficer: true },
		resume: { id: "res_1", name: "Software Engineer Resume" },
		openCommentCount: 2,
		requestedAt: REQUESTED_AT,
	});
	assert.deepEqual(built, {
		studentUserId: "u_student",
		tenantId: "tenant_kits",
		resumeId: "res_1",
		resumeName: "Software Engineer Resume",
		reviewerName: "Ms. Rao",
		reviewerRole: "PLACEMENT_OFFICER",
		openCommentCount: 2,
		requestedAt: "2026-12-08T05:00:00.000Z",
		reviewerUserId: "u_po",
	});
});

test("notice: faculty by default, no reviewer id when the reviewer is not on Polymath", () => {
	const built = buildRevisionNotice({
		student: { id: "u_student", tenantId: "tenant_kits" },
		reviewer: { name: "", isPlacementOfficer: false },
		resume: { id: "res_1", name: null },
		openCommentCount: 0,
		requestedAt: REQUESTED_AT,
	});
	assert.equal(built?.reviewerRole, "FACULTY");
	assert.equal(built?.reviewerName, "Your reviewer");
	assert.equal(built?.resumeName, "Your resume");
	assert.equal(built && "reviewerUserId" in built, false);
});

test("notice: none for a student who is not on Polymath or has no college", () => {
	const base = {
		reviewer: { name: "Dr. Priya", isPlacementOfficer: false },
		resume: { id: "res_1", name: "R" },
		openCommentCount: 1,
		requestedAt: REQUESTED_AT,
	};
	assert.equal(buildRevisionNotice({ ...base, student: null }), null);
	assert.equal(buildRevisionNotice({ ...base, student: { id: "u_student" } }), null);
});

test("post: one call with the key, the JSON notice and the route on the API's base URL", async () => {
	const fake = fakeFetch([200]);
	assert.deepEqual(await postRevisionNotice(notice, options(fake.impl)), { ok: true, attempts: 1 });
	assert.equal(fake.calls.length, 1);
	assert.equal(fake.calls[0].url, "https://api.example.com/internal/resume/revision-requested");
	assert.equal(fake.calls[0].init.method, "POST");
	assert.deepEqual(fake.calls[0].init.headers, { "content-type": "application/json", "x-internal-api-key": "k" });
	assert.deepEqual(JSON.parse(String(fake.calls[0].init.body)), notice);
});

test("post: a network error or a 5xx is retried with the same body, so the API sends one notice", async () => {
	const fake = fakeFetch([new TypeError("fetch failed"), 503, 200]);
	const waits: number[] = [];
	const result = await postRevisionNotice(notice, {
		...options(fake.impl),
		sleep: async (ms) => {
			waits.push(ms);
		},
	});
	assert.deepEqual(result, { ok: true, attempts: 3 });
	assert.deepEqual(waits, [1000, 2000]);
	assert.equal(new Set(fake.calls.map((c) => c.init.body)).size, 1);
});

test("post: gives up after three attempts and says why", async () => {
	const fake = fakeFetch([500, 502, 504]);
	assert.deepEqual(await postRevisionNotice(notice, options(fake.impl)), {
		ok: false,
		attempts: 3,
		reason: "HTTP 504",
	});
});

test("post: a 4xx is not retried (the request itself is wrong)", async () => {
	const fake = fakeFetch([403]);
	assert.deepEqual(await postRevisionNotice(notice, options(fake.impl)), {
		ok: false,
		attempts: 1,
		reason: "HTTP 403",
	});
	assert.equal(fake.calls.length, 1);
});

test("post: a call that hangs times out and is retried", async () => {
	let calls = 0;
	const hanging = ((_url: string, init: RequestInit) => {
		calls++;
		if (calls === 2) return Promise.resolve(response(200));
		return new Promise((_resolve, reject) => {
			init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
		});
	}) as unknown as typeof fetch;
	// AbortSignal.timeout's timer does not keep Node alive; this one does, until the test ends.
	const keepAlive = setInterval(() => {}, 1000);
	try {
		const result = await postRevisionNotice(notice, { ...options(hanging), timeoutMs: 20 });
		assert.deepEqual(result, { ok: true, attempts: 2 });
	} finally {
		clearInterval(keepAlive);
	}
});

test("approval stage: faculty verified, or the placement office (PO verified / approved); nothing else", () => {
	assert.equal(approvalStage("FACULTY_VERIFIED"), "FACULTY");
	assert.equal(approvalStage("PO_VERIFIED"), "PLACEMENT_OFFICE");
	assert.equal(approvalStage("APPROVED"), "PLACEMENT_OFFICE");
	for (const status of ["DRAFT", "SUBMITTED_TO_PO", "FINALIZED_BY_FACULTY", "PO_REVISION_REQUESTED", null, undefined]) {
		assert.equal(approvalStage(status), null, String(status));
	}
});

test("a new approval: once per stage, so PO verified then approved tells the student once", () => {
	assert.equal(isNewApproval("SUBMITTED_TO_FACULTY", "FACULTY_VERIFIED"), true);
	assert.equal(isNewApproval("SUBMITTED_TO_PO", "PO_VERIFIED"), true);
	assert.equal(isNewApproval("FACULTY_VERIFIED", "APPROVED"), true);
	assert.equal(isNewApproval(undefined, "APPROVED"), true);
	assert.equal(isNewApproval("PO_VERIFIED", "APPROVED"), false);
	assert.equal(isNewApproval("APPROVED", "APPROVED"), false);
	assert.equal(isNewApproval("FACULTY_VERIFIED", "FACULTY_VERIFIED"), false);
	assert.equal(isNewApproval("FACULTY_VERIFIED", "SUBMITTED_TO_PO"), false);
});

test("free text: trimmed, null when empty, cut to the limit", () => {
	assert.equal(shortText("  Fix the phone number ", 500), "Fix the phone number");
	assert.equal(shortText("   ", 500), null);
	assert.equal(shortText(undefined, 500), null);
	const cut = shortText("x".repeat(1200), 1000);
	assert.equal(cut?.length, 1000);
	assert.ok(cut?.endsWith("…"));
});

test("ids: deduplicated, empties dropped, order kept", () => {
	assert.deepEqual(uniqueIds([undefined, "u_priya", "", "u_ravi", "u_priya", null, "  "]), ["u_priya", "u_ravi"]);
});

const approvedNotice = (i: number): ResumeNotice => ({
	type: "approved",
	tenantId: "tenant_kits",
	requestedAt: REQUESTED_AT.toISOString(),
	studentUserId: `u_${i}`,
	resumeId: `res_${i}`,
	resumeName: "Resume",
	reviewerName: "Ms. Rao",
	stage: "PLACEMENT_OFFICE",
});

test("notices: one call to the notices route for a small batch", async () => {
	const fake = fakeFetch([200]);
	const results = await postResumeNotices([approvedNotice(1), approvedNotice(2)], options(fake.impl));
	assert.deepEqual(results, [{ ok: true, attempts: 1 }]);
	assert.equal(fake.calls[0].url, "https://api.example.com/internal/resume/notices");
	assert.deepEqual(
		JSON.parse(String(fake.calls[0].init.body)).notices.map((n: ResumeNotice) => n.type),
		["approved", "approved"],
	);
});

test("notices: a bulk approval over the API's limit goes in several calls, each retried on its own", async () => {
	const fake = fakeFetch([200, 503, 200]);
	const notices = Array.from({ length: MAX_NOTICES + 5 }, (_, i) => approvedNotice(i));
	const results = await postResumeNotices(notices, options(fake.impl));
	assert.deepEqual(results, [
		{ ok: true, attempts: 1 },
		{ ok: true, attempts: 2 },
	]);
	const sizes = fake.calls.map((c) => JSON.parse(String(c.init.body)).notices.length);
	assert.deepEqual(sizes, [MAX_NOTICES, 5, 5]);
});

test("notices: nothing to send, no call", async () => {
	const fake = fakeFetch([]);
	assert.deepEqual(await postResumeNotices([], options(fake.impl)), []);
	assert.equal(fake.calls.length, 0);
});
