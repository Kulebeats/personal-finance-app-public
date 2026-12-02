/**
 * Transactions Route Middleware
 *
 * Attachment upload configuration (multer) and the upload error handler,
 * extracted unchanged from transactions.routes.ts so the router stays glue
 * (Rule 15).
 *
 * @module modules/transactions/transactions.route-middleware
 */

import type { Request, Response, NextFunction } from "express";
import multer, { MulterError } from "multer";
import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
import { sanitizeUploadExtension } from "../../core/uploads";

const ATTACHMENT_EXTENSION_BY_MIME = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "application/pdf": ".pdf",
} as const;

const ALLOWED_ATTACHMENT_MIME_TYPES = Object.keys(
  ATTACHMENT_EXTENSION_BY_MIME,
);

// Configure multer for file uploads
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const tempDir = path.join(process.cwd(), "uploads", "temp");
      if (!fs.existsSync(tempDir)) {
        fs.mkdirSync(tempDir, { recursive: true });
      }
      cb(null, tempDir);
    },
    filename: (req, file, cb) => {
      try {
        const extension = sanitizeUploadExtension(
          file.mimetype,
          ATTACHMENT_EXTENSION_BY_MIME,
        );
        cb(null, `${randomUUID()}${extension}`);
      } catch (error) {
        cb(error as Error, "");
      }
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB max
  fileFilter: (req, file, cb) => {
    if (ALLOWED_ATTACHMENT_MIME_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error("Invalid file type. Allowed: JPEG, PNG, PDF"));
    }
  },
});

/** Single-file attachment upload under the "file" field. */
export const attachmentUpload = upload.single("file");

/**
 * Multer / file-type error handler. Mounted last on the transactions router.
 * Express identifies error handlers by arity, so keep all four parameters.
 */
export function handleUploadErrors(
  err: Error,
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (err instanceof MulterError) {
    let message = "File upload error";
    let code = "UPLOAD_ERROR";

    switch (err.code) {
      case "LIMIT_FILE_SIZE":
        message = "File too large. Maximum size is 5MB";
        code = "FILE_TOO_LARGE";
        break;
      case "LIMIT_UNEXPECTED_FILE":
        message = "Unexpected field name for file upload";
        code = "UNEXPECTED_FIELD";
        break;
    }

    return res.status(400).json({
      success: false,
      error: { code, message },
    });
  }

  if (err.message?.includes("Invalid file type")) {
    return res.status(400).json({
      success: false,
      error: {
        code: "INVALID_FILE_TYPE",
        message: err.message,
      },
    });
  }

  next(err);
}
