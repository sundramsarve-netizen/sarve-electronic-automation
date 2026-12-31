
import express from "express";
import { google } from "googleapis";
import dotenv from "dotenv";
import crypto from "crypto";
import multer from "multer";
import fs from "fs";
import { generateScript } from "./studio/script.js";

dotenv.config();

const REQUIRED_ENV = [
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_REFRESH_TOKEN",
  "UPLOAD_API_KEY",
  "SARVAM_API_KEY"
];

const missingEnv = REQUIRED_ENV.filter(
  (name) => !process.env[name]?.trim()
);

if (missingEnv.length > 0) {
  console.error("Missing environment variables:", missingEnv.join(", "));
  process.exit(1);
}

const MAX_VIDEO_MB = 200;
const app = express();

app.use(express.json({ limit: "100kb" }));

app.get("/", (req, res) => {
  res.send("Sarve Electronic Automation Server Running!");
});

app.get("/health", (req, res) => {
  res.json({
    status: "OK",
    project: "Sarve Electronic Automation"
  });
});

app.get("/check-env", (req, res) => {
  res.json({
    clientId: !!process.env.GOOGLE_CLIENT_ID,
    clientSecret: !!process.env.GOOGLE_CLIENT_SECRET,
    refreshToken: !!process.env.GOOGLE_REFRESH_TOKEN,
    sarvamApiKey: !!process.env.SARVAM_API_KEY
  });
});

function getYouTubeClient() {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET
  );

  oauth2Client.setCredentials({
    refresh_token: process.env.GOOGLE_REFRESH_TOKEN
  });

  return google.youtube({
    version: "v3",
    auth: oauth2Client
  });
}

function requireApiKey(req, res, next) {
  const given = Buffer.from(req.get("x-api-key") || "");
  const expected = Buffer.from(process.env.UPLOAD_API_KEY);

  if (
    given.length !== expected.length ||
    !crypto.timingSafeEqual(given, expected)
  ) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}

const upload = multer({
  dest: "uploads/",
  limits: {
    fileSize: MAX_VIDEO_MB * 1024 * 1024,
    files: 1
  }
});

function receiveVideo(req, res, next) {
  upload.single("video")(req, res, (err) => {
    if (!err) return next();

    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        error: `Video is larger than ${MAX_VIDEO_MB} MB`
      });
    }

    if (
      err.code === "LIMIT_UNEXPECTED_FILE" ||
      err.code === "LIMIT_FILE_COUNT"
    ) {
      return res.status(400).json({
        error: "Send exactly one file in the 'video' field"
      });
    }

    console.error("File receive error:", err.message);

    res.status(400).json({
      error: "Could not read the uploaded file"
    });
  });
}

function findUploadProblem(file, title, description) {
  if (!file) return "Video file missing";
  if (file.size === 0) return "Video file is empty";

  if (
    !file.mimetype.startsWith("video/") &&
    file.mimetype !== "application/octet-stream"
  ) {
    return "File must be a video";
  }

  if (
    typeof title !== "string" ||
    typeof description !== "string"
  ) {
    return "Title and description must be single text fields";
  }

  if ([...title].length > 100) {
    return "Title must be 100 characters or fewer";
  }

  if (Buffer.byteLength(description) > 5000) {
    return "Description must be 5000 bytes or fewer";
  }

  if (/[<>]/.test(title + description)) {
    return "Title and description cannot contain < or >";
  }

  return null;
}

function describeUploadError(error) {
  const data = error.response?.data?.error;
  const reason =
    typeof data === "string"
      ? data
      : data?.errors?.[0]?.reason;

  if (reason === "invalid_grant") {
    return [502, "Google refresh token is expired or revoked"];
  }

  if (
    reason === "invalid_client" ||
    reason === "unauthorized_client"
  ) {
    return [
      502,
      "Google client ID or secret does not match the refresh token"
    ];
  }

  if (
    [
      "quotaExceeded",
      "uploadLimitExceeded",
      "rateLimitExceeded"
    ].includes(reason)
  ) {
    return [429, "YouTube upload limit reached. Try again later"];
  }

  if (reason === "youtubeSignupRequired") {
    return [502, "This Google account has no YouTube channel"];
  }

  return [502, "Video upload failed"];
}

// YouTube video upload
app.post(
  "/upload-video",
  requireApiKey,
  receiveVideo,
  async (req, res) => {
    try {
      const title =
        req.body?.title || "Sarve Electronic Video";

      const description =
        req.body?.description || "Sarve Electronic";

      const problem = findUploadProblem(
        req.file,
        title,
        description
      );

      if (problem) {
        return res.status(400).json({
          error: problem
        });
      }

      const response = await getYouTubeClient().videos.insert({
        part: ["snippet", "status"],
        requestBody: {
          snippet: {
            title,
            description,
            tags: [
              "SarveElectronic",
              "Electronics",
              "Arduino"
            ],
            categoryId: "28"
          },
          status: {
            privacyStatus: "private"
          }
        },
        media: {
          body: fs.createReadStream(req.file.path)
        }
      });

      res.json({
        success: true,
        videoId: response.data.id,
        privacy: "private"
      });
    } catch (error) {
      console.error("Upload error:", error.message);

      const [status, message] =
        describeUploadError(error);

      res.status(status).json({
        error: message
      });
    } finally {
      if (req.file) {
        await fs.promises
          .unlink(req.file.path)
          .catch((err) => {
            console.error(
              "Temp file cleanup failed:",
              err.message
            );
          });
      }
    }
  }
);

// Hindi AI script generation
app.post(
  "/generate-script",
  requireApiKey,
  async (req, res) => {
    try {
      const { topic, format } = req.body || {};

      const script = await generateScript({
        topic,
        format
      });

      res.json({
        success: true,
        script
      });
    } catch (error) {
      console.error("Script error:", error.message);

      res.status(error.status || 500).json({
        error: error.status
          ? error.message
          : "Script generation failed"
      });
    }
  }
);

// Sarvam AI Hindi male voice generation
app.post(
  "/generate-voice",
  requireApiKey,
  async (req, res) => {
    try {
      const { text } = req.body || {};

      if (
        typeof text !== "string" ||
        !text.trim() ||
        text.length > 2500
      ) {
        return res.status(400).json({
          error: "Text must be 1 to 2500 characters"
        });
      }

      const response = await fetch(
        "https://api.sarvam.ai/text-to-speech",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "api-subscription-key": process.env.SARVAM_API_KEY
          },
          body: JSON.stringify({
            text: text.trim(),
            model: "bulbul:v3",
            speaker: "shubh",
            language_code: "hi-IN",
            output_audio_codec: "mp3"
          })
        }
      );

      if (!response.ok) {
        const details = await response.text().catch(() => "");

        console.error(
          "Sarvam API returned status:",
          response.status,
          details.slice(0, 1000)
        );

        return res.status(502).json({
          error: "Sarvam voice generation failed"
        });
      }

      const result = await response.json();

      if (
        !Array.isArray(result.audios) ||
        !result.audios[0]
      ) {
        console.error("Sarvam returned no audio:", result);

        return res.status(502).json({
          error: "Sarvam audio was not returned"
        });
      }

      const audio = Buffer.from(
        result.audios[0],
        "base64"
      );

      res.setHeader("Content-Type", "audio/mpeg");

      res.setHeader(
        "Content-Disposition",
        'attachment; filename="sarve-voice.mp3"'
      );

      res.send(audio);
    } catch (error) {
      console.error("Voice error:", error.message);

      if (!res.headersSent) {
        res.status(502).json({
          error: "Voice generation failed"
        });
      }
    }
  }
);

// Last-resort error handler
app.use((err, req, res, next) => {
  console.error("Request error:", err.message);

  if (res.headersSent) {
    return next(err);
  }

  res.status(err.status || 500).json({
    error: "Request could not be processed"
  });
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Sarve Electronic Automation started");
});
