import { and, eq, sql } from "drizzle-orm";
import { schema } from "@/integrations/drizzle";
import { db } from "@/integrations/drizzle/client";
import { hashPassword } from "@/utils/password";

export type SsoPasswordResync = "updated" | "created" | "no_user";

/**
 * Bring an SSO user's stored credential back in line with the password the SSO
 * route derives for them.
 *
 * The SSO route derives each user's password from their email and the main app's
 * JWT secret. When that secret is rotated, the password it derives changes, but the
 * hash stored at sign-up does not — so every existing user fails to sign in. The
 * caller has already verified the main app's token, which proves who the user is,
 * so it is safe to overwrite their stored password with the newly derived one.
 *
 * - `updated`: the user's credential account now holds the new password.
 * - `created`: the user had no credential account (e.g. OAuth-only); one was added.
 * - `no_user`: no resume user has this email; the caller should sign them up.
 */
export async function resyncSsoPassword(email: string, password: string): Promise<SsoPasswordResync> {
	const [existing] = await db
		.select({ id: schema.user.id })
		.from(schema.user)
		.where(eq(sql`lower(trim(${schema.user.email}))`, email.trim().toLowerCase()))
		.limit(1);

	if (!existing) return "no_user";

	const passwordHash = await hashPassword(password);

	const updated = await db
		.update(schema.account)
		.set({ password: passwordHash })
		.where(and(eq(schema.account.userId, existing.id), eq(schema.account.providerId, "credential")))
		.returning({ id: schema.account.id });

	if (updated.length > 0) return "updated";

	// Better Auth's own sign-up links a credential account with accountId = user id.
	await db.insert(schema.account).values({
		accountId: existing.id,
		providerId: "credential",
		userId: existing.id,
		password: passwordHash,
	});

	return "created";
}
