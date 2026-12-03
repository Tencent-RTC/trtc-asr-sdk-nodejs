/** Synchronous flash recognition (POST /v3/flash_transcribe).
 * Credentials: TRTC_ASR_SDK_APP_ID, TRTC_ASR_SECRET_KEY.
 * Usage: npx ts-node examples/v3-flash-asr.ts [-f local.wav | -u URL] [--fmt wav] bigmodel
 */
import * as fs from "fs";
import { v3 } from "../src/index";

async function main() {
  const sdkAppId = Number(process.env.TRTC_ASR_SDK_APP_ID || 0);
  const secretKey = process.env.TRTC_ASR_SECRET_KEY || "";
  if (!sdkAppId || !secretKey) throw new Error("Set TRTC_ASR_SDK_APP_ID and TRTC_ASR_SECRET_KEY first.");
  const args = process.argv.slice(2);
  const engine = args.pop();
  let file = "";
  let url = "";
  let format = "wav";
  for (let i = 0; i < args.length; ++i) {
    if (args[i] === "-f") file = args[++i];
    if (args[i] === "-u") url = args[++i];
    if (args[i] === "--fmt") format = args[++i];
  }
  if (!engine || (!file === !url)) throw new Error("Pass exactly one of -f FILE or -u URL, plus engine.");
  const req: v3.FlashTranscribeRequest = {
    engine_model_type: engine,
    voice_format: format,
    language: engine === "bigmodel" ? "zh" : undefined,
    word_info: 1,
    url: url || undefined,
    data: file ? fs.readFileSync(file) : undefined,
  };
  const result = await new v3.FlashRecognizer(v3.newCredential(sdkAppId, secretKey)).recognize(req);
  console.log(JSON.stringify(result, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
