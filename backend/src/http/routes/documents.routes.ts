import {
  documentIdParam,
  listDocumentsQuery,
  uploadFieldsSchema,
  versionIdParam,
  renameConversationSchema,
} from "../../contract/index.js";
import { Router } from "express";
import multer from "multer";
import { env } from "../../env.js";
import { badRequest } from "../../errors.js";
import * as documents from "../../modules/documents/document.service.js";
import { attachmentDisposition } from "../headers.js";
import { clientIp, rateLimit } from "../middleware/rateLimit.js";
import { currentUser } from "../middleware/requireAuth.js";
import { body, params, query, validateBody, validateParams, validateQuery } from "../middleware/validate.js";

export const documentsRouter: Router = Router();

/**
 * Uploads are buffered in memory.
 *
 * At a 25 MB cap and this concurrency that is a few hundred MB worst case,
 * which is cheaper and simpler than a temp-file dance: the bytes are needed
 * whole anyway to checksum them and hand them to the parser. If the cap ever
 * rises past ~100 MB this should become `multer.diskStorage`.
 */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.MAX_UPLOAD_MB * 1024 * 1024,
    files: 1,
    fields: 8,
    fieldSize: 2048,
  },
});

documentsRouter.get("/", validateQuery(listDocumentsQuery), async (req, res) => {
  const user = currentUser(req);
  const { limit, cursor, q } = query(req, listDocumentsQuery);
  const page = await documents.listDocuments({ userId: user.id, limit, cursor, q });
  res.json(page);
});

documentsRouter.post(
  "/",
  rateLimit({
    name: "upload",
    limit: 60,
    windowMs: 60 * 60_000,
    message: "Upload limit reached for this hour.",
  }),
  upload.single("file"),
  validateBody(uploadFieldsSchema),
  async (req, res) => {
    const user = currentUser(req);
    const file = req.file;
    if (!file) throw badRequest("Attach a file in the `file` field.");

    const fields = body(req, uploadFieldsSchema);
    const result = await documents.uploadDocument({
      userId: user.id,
      // Browsers send the filename as latin-1 in multipart headers; re-decode
      // so "Rapport_été.pdf" is not mangled in the document title.
      filename: Buffer.from(file.originalname, "latin1").toString("utf8"),
      bytes: file.buffer,
      documentId: fields.documentId,
      title: fields.title,
      ip: clientIp(req),
    });

    res.status(202).json(result);
  },
);

documentsRouter.get("/:documentId", validateParams(documentIdParam), async (req, res) => {
  const user = currentUser(req);
  const { documentId } = params(req, documentIdParam);
  res.json(await documents.getDocument(user.id, documentId));
});

documentsRouter.patch(
  "/:documentId",
  validateParams(documentIdParam),
  validateBody(renameConversationSchema),
  async (req, res) => {
    const user = currentUser(req);
    const { documentId } = params(req, documentIdParam);
    const { title } = body(req, renameConversationSchema);
    res.json(await documents.renameDocument(user.id, documentId, title));
  },
);

documentsRouter.delete("/:documentId", validateParams(documentIdParam), async (req, res) => {
  const user = currentUser(req);
  const { documentId } = params(req, documentIdParam);
  const summary = await documents.deleteDocument(user.id, documentId, clientIp(req));
  res.json(summary);
});

/* ── versions ──────────────────────────────────────────────────────────────── */

documentsRouter.get(
  "/versions/:versionId/file",
  validateParams(versionIdParam),
  async (req, res) => {
    const user = currentUser(req);
    const { versionId } = params(req, versionIdParam);
    const file = await documents.downloadOriginal(user.id, versionId);

    res.setHeader("Content-Type", file.mimeType);
    res.setHeader("Content-Length", file.bytes.byteLength);
    // `attachment` and a strict CSP: an uploaded HTML-ish file must never be
    // rendered in the app's origin.
    res.setHeader("Content-Disposition", attachmentDisposition(file.filename));
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.send(file.bytes);
  },
);

documentsRouter.post(
  "/versions/:versionId/reprocess",
  validateParams(versionIdParam),
  rateLimit({ name: "reprocess", limit: 30, windowMs: 60 * 60_000 }),
  async (req, res) => {
    const user = currentUser(req);
    const { versionId } = params(req, versionIdParam);
    res.status(202).json(await documents.reprocessVersion(user.id, versionId));
  },
);

documentsRouter.delete(
  "/versions/:versionId",
  validateParams(versionIdParam),
  async (req, res) => {
    const user = currentUser(req);
    const { versionId } = params(req, versionIdParam);
    res.json(await documents.deleteVersion(user.id, versionId, clientIp(req)));
  },
);
