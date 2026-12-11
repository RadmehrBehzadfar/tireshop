/**
 * Create or re-activate the owner account. The logic behind
 * scripts/create-owner.mjs, kept here so it is typed and can be exercised
 * against an in-memory database; the script only adds argument parsing, the
 * terminal checks and the one-time password's single printing.
 *
 * Everything happens in one transaction:
 *   - refuse if any live owner exists, unless `force`;
 *   - create the account, or promote and re-activate the one that already
 *     has this email (an erasure mark is cleared);
 *   - set the new credential and clear any TOTP enrolment, so the owner
 *     enrols a second factor at first sign-in;
 *   - sign the account out everywhere and spend its outstanding emailed
 *     tokens, so nothing issued under an old credential outlives this one;
 *   - write an audit row saying what was done, never the credential.
 */

import { and, eq, isNull, sql } from "drizzle-orm";

import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "@/lib/auth/password";

import type { Db } from "../client";
import { auditLog, authTokens, sessions, users } from "../schema";

export type CreateOwnerInput = {
  email: string;
  name: string;
  /** The one-time password. The caller generates it and shows it once. */
  password: string;
  /** Allow this even though an owner already exists. */
  force: boolean;
  /** Injectable for tests. */
  now?: number;
};

export type CreateOwnerResult = {
  userId: number;
  /** created: new row. reset: was already the owner. promoted: another role, or erased. */
  action: "created" | "reset" | "promoted";
};

/** A refusal the operator can act on, as opposed to a failure. */
export class OwnerRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerRefusal";
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normaliseOwnerInput(email: string, name: string): { email: string; name: string } {
  const cleanEmail = email.trim().toLowerCase();
  const cleanName = name.trim();
  if (cleanEmail.length > 254 || !EMAIL_PATTERN.test(cleanEmail)) {
    throw new OwnerRefusal(`"${cleanEmail}" is not an email address.`);
  }
  if (cleanName.length === 0 || cleanName.length > 120) throw new OwnerRefusal("the name must be 1 to 120 characters.");
  return { email: cleanEmail, name: cleanName };
}

export async function createOrReactivateOwner(database: Db, input: CreateOwnerInput): Promise<CreateOwnerResult> {
  const { email, name } = normaliseOwnerInput(input.email, input.name);
  if (input.password.length < MIN_PASSWORD_LENGTH || input.password.length > MAX_PASSWORD_LENGTH) {
    throw new OwnerRefusal("the one-time password is outside the accepted length.");
  }
  const credential = await hashPassword(input.password);
  const now = input.now ?? Date.now();

  return database.transaction(async (tx) => {
    const owners = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.role, "owner"), isNull(users.deletedAt)))
      .for("update");
    if (owners.length > 0 && !input.force) {
      throw new OwnerRefusal(
        `${owners.length === 1 ? "an owner account already exists" : `${owners.length} owner accounts already exist`}. ` +
          "Pass --force to create or re-activate this one as well (for example, to recover a lost owner login).",
      );
    }

    const [existing] = await tx
      .select({ id: users.id, role: users.role, deletedAt: users.deletedAt })
      .from(users)
      .where(sql`lower(${users.email}) = ${email}`)
      .limit(1)
      .for("update");

    const credentialAndState = {
      name,
      passwordHash: credential.passwordHash,
      passwordSalt: credential.passwordSalt,
      role: "owner",
      // The operator is vouching for the address by typing it.
      emailVerifiedAt: now,
      // A fresh second factor is enrolled at first sign-in.
      totpSecretEnc: null,
      totpEnabledAt: null,
      totpRecoveryHashes: null,
      deletedAt: null,
      updatedAt: now,
    };

    let userId: number;
    let action: CreateOwnerResult["action"];
    if (existing) {
      userId = existing.id;
      action = existing.role === "owner" && existing.deletedAt === null ? "reset" : "promoted";
      await tx.update(users).set(credentialAndState).where(eq(users.id, userId));
      await tx.delete(sessions).where(eq(sessions.userId, userId));
      await tx
        .update(authTokens)
        .set({ usedAt: now, updatedAt: now })
        .where(and(eq(authTokens.userId, userId), isNull(authTokens.usedAt)));
    } else {
      action = "created";
      const [inserted] = await tx
        .insert(users)
        .values({ email, accountType: "retail", marketingOptIn: false, createdAt: now, ...credentialAndState })
        .returning({ id: users.id });
      if (!inserted) throw new Error("the insert returned no row");
      userId = inserted.id;
    }

    await tx.insert(auditLog).values({
      userId,
      actorEmail: null,
      actorRole: "system",
      action: action === "created" ? "create" : "update",
      entity: "user",
      entityId: userId,
      summary:
        action === "created"
          ? "Owner account created from the command line (db:create-owner)"
          : action === "reset"
            ? "Owner credentials reset from the command line (db:create-owner)"
            : "Owner role granted and account re-activated from the command line (db:create-owner)",
      // What changed, never the credential.
      before: existing ? JSON.stringify({ role: existing.role, erased: existing.deletedAt !== null }) : null,
      after: JSON.stringify({ role: "owner", secondFactor: "enrolment required", sessions: "revoked" }),
      ip: null,
      occurredAt: now,
      createdAt: now,
      updatedAt: now,
    });

    return { userId, action };
  });
}
