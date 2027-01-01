import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import ffmpegPath from "ffmpeg-static";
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
  "SARVAM_API_KEY",
  "GEMINI_API_KEY"
];

const missingEnv = REQUIRED_ENV.filter(
  (name) => !process.env[name]?.trim()
);

if (missingEnv.length > 0) {
  console.error(
    "Missing environment variables:",
    missingEnv.join(", ")
  );
  process.exit(1);
}

const MAX_VIDEO_MB = 200;
const MAX_VOICE_CHARS = 2500;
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
    uploadApiKey: !!process.env.UPLOAD_API_KEY,
    sarvamApiKey: !!process.env.SARVAM_API_KEY,
    geminiApiKey: !!process.env.GEMINI_API_KEY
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

// Sarvam AI voice generator
async function generateSarvamAudio(text) {
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.length > MAX_VOICE_CHARS
  ) {
    const error = new Error(
      `Voice text must be 1 to ${MAX_VOICE_CHARS} characters`
    );
    error.status = 400;
    throw error;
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
        pace: 1.0,
        pitch: 0,
        loudness: 1.0,
        output_audio_codec: "mp3"
      }),
      signal: AbortSignal.timeout(90000)
    }
  );

  if (!response.ok) {
    const details = await response.text().catch(() => "");

    console.error(
      "Sarvam API error:",
      response.status,
      details.slice(0, 500)
    );

    const error = new Error("Sarvam voice generation failed");
    error.status = 502;
    throw error;
  }

  const result = await response.json();

  if (
    !Array.isArray(result.audios) ||
    !result.audios[0]
  ) {
    const error = new Error("Sarvam audio was not returned");
    error.status = 502;
    throw error;
  }

  return Buffer.from(result.audios[0], "base64");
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

// Sarvam AI voice generation
app.post(
  "/generate-voice",
  requireApiKey,
  async (req, res) => {
    try {
      const audio = await generateSarvamAudio(
        req.body?.text
      );

      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="sarve-voice.mp3"'
      );

      res.send(audio);
    } catch (error) {
      console.error("Voice error:", error.message);

      res.status(error.status || 502).json({
        error: error.status
          ? error.message
          : "Voice generation failed"
      });
    }
  }
);

// Generate script and voice together
app.post(
  "/generate-content",
  requireApiKey,
  async (req, res) => {
    try {
      const { topic, format } = req.body || {};

      // Step 1: Generate Hindi script
      const script = await generateScript({
        topic,
        format
      });

      // Step 2: Combine scene narration
      const narration = script.scenes
        .map((scene) => scene.narration)
        .join(" ");

      if (narration.length > MAX_VOICE_CHARS) {
        return res.status(400).json({
          error:
            "Script narration is too long for one voice request. Try a Short format.",
          script
        });
      }

      // Step 3: Generate Sarvam MP3
      const audio = await generateSarvamAudio(narration);

      // Step 4: Return script and audio
      res.json({
        success: true,
        script,
        voice: {
          filename: "sarve-voice.mp3",
          speaker: "shubh",
          language: "hi-IN",
          mimeType: "audio/mpeg",
          audioBase64: audio.toString("base64")
        }
      });
    } catch (error) {
      console.error("Content generation error:", error.message);

      res.status(error.status || 502).json({
        error: error.status
          ? error.message
          : "Content generation failed"
      });
    }
  }
);

// Automatic MP4 Video Generator
function createVideoWithFFmpeg(audioPath, outputPath, format) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(new Error("FFmpeg binary not found"));
    }

    const size =
      format === "short" ? "1080x1920" : "1920x1080";

    const args = [
      "-y",
      "-f", "lavfi",
      "-i", `color=c=0x071b35:s=${size}:r=30`,
      "-i", audioPath,
      "-map", "0:v:0",
      "-map", "1:a:0",
      "-c:v", "libx264",
      "-preset", "veryfast",
      "-tune", "stillimage",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      "-b:a", "128k",
      "-shortest",
      "-movflags", "+faststart",
      outputPath
    ];

    const process = spawn(ffmpegPath, args);
    let errorText = "";

    process.stderr.on("data", (data) => {
      errorText += data.toString();
      if (errorText.length > 4000) {
        errorText = errorText.slice(-4000);
      }
    });

    process.on("error", reject);

    process.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        console.error("FFmpeg error:", errorText);
        reject(new Error("MP4 video creation failed"));
      }
    });
  });
}

// Generate Hindi script, voice and MP4 video

app.post(
  "/generate-video",
  requireApiKey,
  async (req, res) => {
    let tempDir;

    try {
      
      const { topic, format = "short" } = req.body || {};

      if (
        typeof topic !== "string" ||
        !topic.trim() ||
        topic.length > 300
      ) {
        return res.status(400).json({
          error: "Please provide a valid video topic"
        });
      }

      if (!["short", "long"].includes(format)) {
        return res.status(400).json({
          error: "Format must be short or long"
        });
      }

      // Step 1: Generate Hindi script
      console.log("VIDEO STEP 1: Starting script generation");
      const script = await generateScript({
        topic: topic.trim(),
        format
      });

      if (
        !script ||
        !Array.isArray(script.scenes) ||
        script.scenes.length === 0
      ) {
        throw new Error("Valid script scenes were not generated");
      }

      // Step 2: Combine narration
      const narration = script.scenes
        .map((scene) => scene.narration)
        .filter((line) => typeof line === "string" && line.trim())
        .join(" ");

      if (!narration || narration.length > MAX_VOICE_CHARS) {
        return res.status(400).json({
          error: "Narration is too long. Please try a shorter topic."
        });
      }

      // Step 3: Generate Hindi AI voice
      const audio = await generateSarvamAudio(narration);

      // Step 4: Create temporary files
      tempDir = await fs.promises.mkdtemp(
        path.join(os.tmpdir(), "sarve-video-")
      );

      const audioPath = path.join(tempDir, "voice.mp3");
      const outputPath = path.join(tempDir, "sarve-video.mp4");

      await fs.promises.writeFile(audioPath, audio);

      // Step 5: Create MP4 using FFmpeg
      await createVideoWithFFmpeg(
        audioPath,
        outputPath,
        format
      );

      // Step 6: Send MP4 to the user
      res.download(
        outputPath,
        "sarve-electronic-video.mp4",
        async (error) => {
          await fs.promises.rm(tempDir, {
            recursive: true,
            force: true
          }).catch(() => {});

          if (error) {
            console.error("Video download error:", error.message);
          }
        }
      );

    } catch (error) {
      console.error("Video generation error:", error.message);

      if (tempDir) {
        await fs.promises.rm(tempDir, {
          recursive: true,
          force: true
        }).catch(() => {});
      }

      if (!res.headersSent) {
        res.status(error.status || 500).json({
          error: error.status
            ? error.message
            : "Automatic video generation failed"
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
