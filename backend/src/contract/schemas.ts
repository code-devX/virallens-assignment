import { z } from "zod";
import { LIMITS } from "./constants.js";

const email = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(LIMITS.email.max)
  .email("Enter a valid email address");

/**
 * Length-first policy (NIST SP 800-63B). We reject the obvious cases a
 * dictionary check would catch, and leave the rest to length.
 */
const password = z
  .string()
  .min(LIMITS.password.min, `Use at least ${LIMITS.password.min} characters`)
  .max(LIMITS.password.max)
  .refine((v) => !/^\s|\s$/.test(v), "Password cannot start or end with a space")
  .refine(
    (v) => !/^(?:password|passw0rd|letmein|qwerty|welcome)\d*!?$/i.test(v),
    "That password is too common",
  );

export const signupSchema = z.object({
  email,
  password,
  displayName: z.string().trim().min(1).max(80).optional(),
});

export const loginSchema = z.object({ email, password: z.string().min(1).max(LIMITS.password.max) });

/** Re-entering the password before an irreversible action. */
export const confirmPasswordSchema = z.object({
  password: z.string().min(1).max(LIMITS.password.max),
});

export const uuid = z.string().uuid();

export const documentIdParam = z.object({ documentId: uuid });
export const versionIdParam = z.object({ versionId: uuid });
export const conversationIdParam = z.object({ conversationId: uuid });

export const listDocumentsQuery = z.object({
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  q: z.string().trim().max(200).optional(),
});

export const uploadFieldsSchema = z.object({
  /** Supply to add a new version of an existing document instead of a new one. */
  documentId: uuid.optional(),
  title: z.string().trim().min(1).max(LIMITS.documentTitle.max).optional(),
});

export const askSchema = z.object({
  question: z.string().trim().min(LIMITS.question.min).max(LIMITS.question.max),
  conversationId: uuid.optional(),
  /** Restrict retrieval to these documents. Empty/absent means "all of mine". */
  documentIds: z.array(uuid).max(100).optional(),
});

export const renameConversationSchema = z.object({
  title: z.string().trim().min(1).max(LIMITS.conversationTitle.max),
});

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type AskInput = z.infer<typeof askSchema>;
export type UploadFields = z.infer<typeof uploadFieldsSchema>;
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuery>;
