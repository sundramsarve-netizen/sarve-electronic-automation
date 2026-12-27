import express from "express";
import { google } from "googleapis";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json());

app.get("/", (req, res) => {
  res.send("Sarve Electronic Automation Server Running!");
});

app.get("/health", (req, res) => {
  res.json({
    status: "OK",
    project: "Sarve Electronic Automation"
  });
});

app.listen(process.env.PORT || 3000, () => {
  console.log("Sarve Electronic Automation started");
});
