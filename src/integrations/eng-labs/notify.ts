/**
 * Tells the student, through Polymath's notification service, that their resume
 * was sent back for changes. Resume Builder does not send email itself: the
 * Polymath API sends an in-app notification and an email
 * (POST /internal/resume/revision-requested, eng-labs-monorepo PR #810).
 *
 * Never awaited by the status change: the verdict is already saved, and a slow
 * or failed notice must not hold up or fail the reviewer. A failed call is
 * retried; every attempt carries the same requestedAt, so the API sends one
 * notice however many attempts reach it.
 */

export const REVISION_STATUSES = ["FACULTY_REVISION_REQUESTED", "PO_REVISION_REQUESTED"] as const;

export function isRevisionStatus(status: string): status is (typeof REVISION_STATUSES)[number] {
	return (REVISION_STATUSES as readonly string[]).includes(status);
}

/** The API refuses names over 200 characters; a long resume name still gets its notice. */
const MAX_NAME = 200;

export function shortName(value: string | null | undefined, fallback: string): string {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return fallback;
	return trimmed.length <= MAX_NAME ? trimmed : `${trimmed.slice(0, MAX_NAME - 1).trimEnd()}…`;
}

export type RevisionNotice = {
	studentUserId: string;
	tenantId: string;
	resumeId: string;
	resumeName: string;
	reviewerName: string;
	reviewerRole: "FACULTY" | "PLACEMENT_OFFICER";
	openCommentCount: number;
	requestedAt: string;
	reviewerUserId?: string;
};

export function buildRevisionNotice(input: {
	student: { id: string; tenantId?: string } | null;
	reviewer: { id?: string; name?: string | null; isPlacementOfficer: boolean };
	resume: { id: string; name?: string | null };
	openCommentCount: number;
	requestedAt: Date;
}): RevisionNotice | null {
	if (!input.student?.tenantId) return null;
	return {
		studentUserId: input.student.id,
		tenantId: input.student.tenantId,
		resumeId: input.resume.id,
		resumeName: shortName(input.resume.name, "Your resume"),
		reviewerName: shortName(input.reviewer.name, "Your reviewer"),
		reviewerRole: input.reviewer.isPlacementOfficer ? "PLACEMENT_OFFICER" : "FACULTY",
		openCommentCount: input.openCommentCount,
		requestedAt: input.requestedAt.toISOString(),
		...(input.reviewer.id ? { reviewerUserId: input.reviewer.id } : {}),
	};
}

export const REVISION_PATH = "/internal/resume/revision-requested";

export type PostOptions = {
	apiUrl: string;
	apiKey: string;
	attempts?: number;
	timeoutMs?: number;
	/** Wait before attempt n (1-based, from the second on). */
	backoffMs?: (attempt: number) => number;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
};

export type PostResult = { ok: true; attempts: number } | { ok: false; attempts: number; reason: string };

/**
 * POSTs JSON to one of the API's internal routes, retrying a timeout, a network
 * error or a 5xx. A 4xx is not retried: the request itself is wrong and will be
 * wrong again.
 */
async function postJson(path: string, body: unknown, options: PostOptions): Promise<PostResult> {
	const attempts = options.attempts ?? 3;
	const timeoutMs = options.timeoutMs ?? 5000;
	const backoff = options.backoffMs ?? ((attempt: number) => 1000 * 2 ** (attempt - 2));
	const doFetch = options.fetchImpl ?? fetch;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const url = `${options.apiUrl.replace(/\/+$/, "")}${path}`;

	let reason = "not sent";
	for (let attempt = 1; attempt <= attempts; attempt++) {
		if (attempt > 1) await sleep(backoff(attempt));
		try {
			const response = await doFetch(url, {
				method: "POST",
				headers: { "content-type": "application/json", "x-internal-api-key": options.apiKey },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (response.ok) return { ok: true, attempts: attempt };
			reason = `HTTP ${response.status}`;
			if (response.status < 500) return { ok: false, attempts: attempt, reason };
		} catch (error) {
			reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		}
	}
	return { ok: false, attempts, reason };
}

export function postRevisionNotice(notice: RevisionNotice, options: PostOptions): Promise<PostResult> {
	return postJson(REVISION_PATH, notice, options);
}

// ─────────────────────────────────────────────────────────────────────────────
// The other review updates (eng-labs-monorepo PR #812): POST /internal/resume/notices
// ─────────────────────────────────────────────────────────────────────────────

export const NOTICES_PATH = "/internal/resume/notices";
/** The most notices the API takes in one call; a bigger batch goes in several. */
export const MAX_NOTICES = 200;

type NoticeBase = { tenantId: string; requestedAt: string; reviewerUserId?: string };

export type ResumeNotice =
	| (NoticeBase & {
			type: "approved";
			studentUserId: string;
			resumeId: string;
			resumeName: string;
			reviewerName: string;
			stage: "FACULTY" | "PLACEMENT_OFFICE";
	  })
	| (NoticeBase & {
			type: "lock_changed";
			studentUserId: string;
			resumeId: string;
			resumeName: string;
			reviewerName: string;
			locked: boolean;
			reason: string | null;
	  })
	| (NoticeBase & {
			type: "section_returned";
			facultyUserIds: string[];
			sectionId: string;
			sectionName: string;
			reviewerName: string;
			resumeCount: number;
			notes: string | null;
			hasVoiceNote: boolean;
	  })
	| (NoticeBase & {
			type: "section_submitted_to_po";
			sectionId: string;
			sectionName: string;
			facultyName: string;
			resumeCount: number;
	  })
	| (NoticeBase & {
			type: "resubmitted_to_po";
			studentUserId: string;
			resumeId: string;
			resumeName: string;
			studentName: string;
			poUserId?: string;
	  });

/** The approval stage a status means, or null for a status that is not an approval. */
export function approvalStage(status: string | null | undefined): "FACULTY" | "PLACEMENT_OFFICE" | null {
	if (status === "FACULTY_VERIFIED") return "FACULTY";
	if (status === "PO_VERIFIED" || status === "APPROVED") return "PLACEMENT_OFFICE";
	return null;
}

/**
 * True when moving from previous to next is a new approval for the student: next
 * approves, at a stage the resume was not already approved at (PO_VERIFIED →
 * APPROVED is the same placement-office approval, so it is not told twice).
 */
export function isNewApproval(previous: string | null | undefined, next: string): boolean {
	const stage = approvalStage(next);
	return stage !== null && approvalStage(previous) !== stage;
}

/** Free text cut to the API's limit, or null when empty. */
export function shortText(value: string | null | undefined, max: number): string | null {
	const trimmed = (value ?? "").trim();
	if (!trimmed) return null;
	return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

/** Ids, deduplicated, without empties. */
export function uniqueIds(ids: Array<string | null | undefined>): string[] {
	return [...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0))];
}

/**
 * Sends notices in batches of MAX_NOTICES, one result per batch. Every batch is
 * retried on its own; each notice carries its own requestedAt, so a retried
 * batch sends nothing twice.
 */
export async function postResumeNotices(notices: ResumeNotice[], options: PostOptions): Promise<PostResult[]> {
	const results: PostResult[] = [];
	for (let start = 0; start < notices.length; start += MAX_NOTICES) {
		results.push(await postJson(NOTICES_PATH, { notices: notices.slice(start, start + MAX_NOTICES) }, options));
	}
	return results;
}
