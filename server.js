import express from "express";
import { google } from "googleapis";
import dotenv from "dotenv";
import crypto from "crypto";
import multer from "multer";
import fs from "fs";
dotenv.config();

const app = express();
app.use(express.json());
app.get("/check-env", (req, res) => {
  res.json({
    clientId: !!process.env.GOOGLE_CLIENT_ID,
    clientSecret: !!process.env.GOOGLE_CLIENT_SECRET,
    redirectUri: !!process.env.GOOGLE_REDIRECT_URI
  });
});
const oauthStates = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [state, createdAt] of oauthStates.entries()) {
    if (now - createdAt > 10 * 60 * 1000) {
      oauthStates.delete(state);
    }
  }
}, 60 * 1000);

function getOAuthClient() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );
}

app.get("/", (req, res) => {
  res.send("Sarve Electronic Automation Server Running!");
});

app.get("/health", (req, res) => {
  res.json({
    status: "OK",
    project: "Sarve Electronic Automation"
  });
});

app.get("/auth/google", (req, res) => {
  if (
    !process.env.GOOGLE_CLIENT_ID ||
    !process.env.GOOGLE_CLIENT_SECRET ||
    !process.env.GOOGLE_REDIRECT_URI
  ) {
    return res.status(500).send("Google OAuth environment variables are missing.");
  }

  const state = crypto.randomBytes(32).toString("hex");
  oauthStates.set(state, Date.now());

  const authUrl = getOAuthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.upload"],
    state
  });

  res.redirect(authUrl);
});

app.get("/oauth2callback", async (req, res) => {
  const { code, state, error } = req.query;

  if (error) {
    return res.status(400).send("Google authorization was cancelled.");
  }

  if (!state || !oauthStates.has(state)) {
    return res.status(400).send("Invalid or expired login request. Please try again.");
  }

  oauthStates.delete(state);

  try {
    const { tokens } = await getOAuthClient().getToken(code);

    if (!tokens.refresh_token) {
      return res.send(
        "Login completed, but Google did not return a refresh token. Please try authorization again."
      );
    }

    const safeToken = String(tokens.refresh_token).replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

    res.send(`
      <h2>Google YouTube Authorization Successful!</h2>
      <p>Copy the Refresh Token below and keep it private.</p>
      <textarea rows="5" cols="70" readonly>${safeToken}</textarea>
      <p>Add it to Render as GOOGLE_REFRESH_TOKEN.</p>
      <p>Do not share this token with anyone.</p>
    `);
  } catch (err) {
    console.error("OAuth error:", err.message);
    res.status(500).send("Google authorization failed. Please try again.");
  }
});
const upload = multer({ dest: "uploads/" });

app.post("/upload-video", (req, res, next) => {
  const key = req.get("x-api-key");

  if (!process.env.UPLOAD_API_KEY || key !== process.env.UPLOAD_API_KEY) {
    return res.status(401).json({
      error: "Unauthorized"
    });
  }

  next();
}, upload.single("video"), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: "Video file missing" });
    }

    const oauth2Client = getOAuthClient();
    oauth2Client.setCredentials({
      refresh_token: process.env.GOOGLE_REFRESH_TOKEN
    });

    const youtube = google.youtube({
      version: "v3",
      auth: oauth2Client
    });

    const response = await youtube.videos.insert({
      part: ["snippet", "status"],
      requestBody: {
        snippet: {
          title: req.body.title || "Sarve Electronic Video",
          description: req.body.description || "Sarve Electronic",
          tags: ["SarveElectronic", "Electronics", "Arduino"],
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
    console.error(error.message);
    res.status(500).json({ error: "Video upload failed" });
  }
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Sarve Electronic Automation started");
});
