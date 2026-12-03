import http from "http";
import { AddressInfo } from "net";
import { FlashRecognizer, FlashTranscribeRequest, newCredential } from "../src/v3";
import { ErrorCode } from "../src/errors";

interface Captured {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

async function server(
  response: { status?: number; body: object },
): Promise<{ url: string; close: () => void; request: Promise<Captured> }> {
  let resolveRequest!: (value: Captured) => void;
  const request = new Promise<Captured>((resolve) => { resolveRequest = resolve; });
  const srv = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      resolveRequest({ path: req.url!, headers: req.headers, body: Buffer.concat(chunks) });
      const body = JSON.stringify(response.body);
      res.writeHead(response.status || 200, { "Content-Type": "application/json" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    close: () => srv.close(),
    request,
  };
}

function makeRequest(extra: Partial<FlashTranscribeRequest> = {}): FlashTranscribeRequest {
  return { engine_model_type: "bigmodel", voice_format: "wav", data: Buffer.from([0, 1, 255]), ...extra };
}

function recognizer(url: string): FlashRecognizer {
  const r = new FlashRecognizer(newCredential(1400000000, "test-secret"));
  r.setEndpoint(url);
  return r;
}

test("JSON data mode header auth and response", async () => {
  const srv = await server({ body: {
    code: 0, message: "success", request_id: "r1", audio_duration: 1800,
    flash_result: [{ channel_id: 0, text: "你好", sentence_list: [{
      text: "你好", start_time: 0, end_time: 1800, speaker_id: 0, speaker_role_name: "teacher",
      word_list: [{ word: "你好", start_time: 0, end_time: 1800 }],
    }] }],
  } });
  try {
    const result = await recognizer(srv.url).recognize(makeRequest({
      voice_format: "WAV", first_channel_only: 0, hotword_list: "腾讯|10",
      filter_dirty: 2, convert_num_mode: 0, word_info: 2, language: "zh",
    }));
    const captured = await srv.request;
    const url = new URL(`${srv.url}${captured.path}`);
    expect(url.pathname).toBe("/v3/flash_transcribe");
    expect(captured.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(captured.headers["x-trtc-sdkappid"]).toBe("1400000000");
    expect(captured.headers["x-trtc-usersig"]).toBeTruthy();
    expect(captured.headers["x-business-name"]).toBeUndefined();
    expect(url.searchParams.get("request_id")).toBeTruthy();
    for (const key of ["sdkappid", "usersig", "business", "engine_model_type", "voice_format", "url"]) {
      expect(url.searchParams.has(key)).toBe(false);
    }

    const root = JSON.parse(captured.body.toString("utf8"));
    expect(root.auth).toBeUndefined();
    const params = root.params;
    expect(params.engine_model_type).toBe("bigmodel");
    expect(params.voice_format).toBe("wav");
    expect(params.source_type).toBe(1);
    expect(Buffer.from(params.data, "base64")).toEqual(Buffer.from([0, 1, 255]));
    expect(params.data_len).toBe(3);
    expect(params.first_channel_only).toBe(0);
    expect(params.hotword_list).toBe("腾讯|10");
    expect(params.filter_dirty).toBe(2);
    expect(params.convert_num_mode).toBe(0);
    expect(params.word_info).toBe(2);
    expect(params.language).toBe("zh");
    for (const key of ["url", "business", "context", "domain"]) {
      expect(params[key]).toBeUndefined();
    }
    for (const key of ["platform", "sdk_lang", "sdk_type", "version"]) {
      expect(params.sdk_info[key]).toBeTruthy();
    }

    expect(result.audio_duration).toBe(1800);
    expect(result.flash_result[0].sentence_list[0].speaker_id).toBe(0);
    expect(result.flash_result[0].sentence_list[0].speaker_role_name).toBe("teacher");
    expect(result.flash_result[0].sentence_list[0].word_list![0].word).toBe("你好");
  } finally { srv.close(); }
});

test("JSON URL mode wire format", async () => {
  const srv = await server({ body: { code: 0, flash_result: [] } });
  try {
    await recognizer(srv.url).recognizeURL("https://example.com/a.wav?x=1&y=2", "wav", "bigmodel");
    const captured = await srv.request;
    const url = new URL(`${srv.url}${captured.path}`);
    expect(captured.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(captured.headers["x-trtc-sdkappid"]).toBe("1400000000");
    expect(captured.headers["x-trtc-usersig"]).toBeTruthy();
    expect(url.searchParams.has("url")).toBe(false);
    const params = JSON.parse(captured.body.toString("utf8")).params;
    expect(params.source_type).toBe(0);
    expect(params.url).toBe("https://example.com/a.wav?x=1&y=2");
    expect(params.data).toBeUndefined();
    expect(params.data_len).toBeUndefined();
  } finally { srv.close(); }
});

test("voiceprint diarization and speaker roles wire format", async () => {
  const srv = await server({ body: {
    code: 0, request_id: "r2", audio_duration: 1000,
    flash_result: [{ channel_id: 0, text: "上课了", sentence_list: [{
      text: "上课了", start_time: 0, end_time: 1000, speaker_id: 1, speaker_role_name: "teacher",
    }] }],
  } });
  try {
    const result = await recognizer(srv.url).recognize(makeRequest({
      speaker_diarization: 3,
      speaker_number: 2,
      voiceprint_ids: ["vp-1"],
      speaker_roles: [{ role_name: "teacher", audio_url: "https://example.com/teacher.wav" }],
    }));
    const captured = await srv.request;
    const params = JSON.parse(captured.body.toString("utf8")).params;
    expect(params.speaker_diarization).toBe(3);
    expect(params.speaker_number).toBe(2);
    expect(params.voiceprint_ids).toEqual(["vp-1"]);
    expect(params.speaker_roles).toEqual([{ role_name: "teacher", audio_url: "https://example.com/teacher.wav" }]);
    expect(result.flash_result[0].sentence_list[0].speaker_role_name).toBe("teacher");
  } finally { srv.close(); }
});

test("server code wins over HTTP status", async () => {
  const srv = await server({ status: 504, body: { code: 5003, message: "recognition timeout", request_id: "r1" } });
  try {
    await expect(recognizer(srv.url).recognize(makeRequest())).rejects.toMatchObject({ code: 5003 });
  } finally { srv.close(); }
});

test.each([
  makeRequest({ engine_model_type: "" }),
  makeRequest({ engine_model_type: "a".repeat(65) }),
  makeRequest({ voice_format: "flac" }),
  makeRequest({ data: Buffer.alloc(0) }),
  makeRequest({ url: "https://example.com/a.wav" }),
  makeRequest({ data: undefined, url: "file:///a.wav" }),
  makeRequest({ first_channel_only: 2 }),
  makeRequest({ first_channel_only: 0, speaker_diarization: 1 }),
  makeRequest({ speaker_diarization: 2 }),
  makeRequest({ speaker_diarization: 3 }),
  makeRequest({ speaker_number: 2 }),
  makeRequest({ speaker_diarization: 1, speaker_number: -1 }),
  makeRequest({ speaker_diarization: 1, voiceprint_ids: ["vp-1"] }),
  makeRequest({ speaker_diarization: 1, speaker_roles: [{ role_name: "t", audio_url: "https://example.com/a.wav" }] }),
  makeRequest({ speaker_diarization: 3, speaker_roles: [{ role_name: "", audio_url: "https://example.com/a.wav" }] }),
  makeRequest({ speaker_diarization: 3, speaker_roles: [{ role_name: "t", audio_url: "ftp://example.com/a.wav" }] }),
  makeRequest({ speaker_diarization: 3, voiceprint_ids: [""] }),
  makeRequest({ speaker_diarization: 3, voiceprint_ids: Array(1001).fill("vp") }),
  makeRequest({ speaker_diarization: 3, speaker_roles: Array(1001).fill({ role_name: "t", audio_url: "https://example.com/a.wav" }) }),
  makeRequest({ word_info: 3 }),
  makeRequest({ filter_punc: 3 }),
  makeRequest({ convert_num_mode: 3 }),
  makeRequest({ input_sample_rate: 8000 }),
  makeRequest({ voice_format: "pcm", input_sample_rate: 16000 }),
  makeRequest({ sample_format: "s16le" }),
  makeRequest({ voice_format: "pcm", sample_format: "f32le" }),
  makeRequest({ hotword_list: Array(129).fill("w|10").join(",") }),
])("local validation %#", async (req) => {
  await expect(recognizer("http://127.0.0.1:1").recognize(req)).rejects.toMatchObject({
    code: ErrorCode.INVALID_PARAM,
  });
});

test("valid voiceprint_ids-only mode 3 passes validation", async () => {
  await expect(recognizer("http://127.0.0.1:1").recognize(
    makeRequest({ speaker_diarization: 3, voiceprint_ids: ["vp-1", "vp-2"] }),
  )).rejects.toMatchObject({ code: ErrorCode.CONNECT_FAILED });
});

test("connection error never leaks usersig", async () => {
  const credential = newCredential(1400000000, "test-secret");
  credential.setUserSig("SECRET-SIG-XYZ");
  const r = new FlashRecognizer(credential);
  r.setEndpoint("http://127.0.0.1:1");
  const err = await r.recognize(makeRequest()).catch((e) => e);
  expect(err.message).not.toContain("SECRET-SIG-XYZ");
  expect(err.message).not.toContain("usersig=");
});

test("oversized audio is rejected locally", async () => {
  await expect(recognizer("http://127.0.0.1:1").recognizeData(
    Buffer.alloc(100 * 1024 * 1024 + 1), "wav", "bigmodel",
  )).rejects.toMatchObject({ code: ErrorCode.INVALID_PARAM });
});

test("oversized non-data JSON params is rejected locally", async () => {
  const longUrl = `https://example.com/${"a".repeat(600)}.wav`;
  const roles = Array.from({ length: 500 }, (_, i) => ({ role_name: `role_${i}`, audio_url: longUrl }));
  const err = await recognizer("http://127.0.0.1:1").recognize(
    makeRequest({ speaker_diarization: 3, speaker_roles: roles }),
  ).catch((e) => e);
  expect(err.code).toBe(ErrorCode.INVALID_PARAM);
  expect(err.message).toContain("256KB");
});
