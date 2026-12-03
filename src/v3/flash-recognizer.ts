/**
 * Synchronous long-audio recognition (POST /v3/flash_transcribe).
 *
 * Uses HTTP header authentication (`X-TRTC-SdkAppId` / `X-TRTC-UserSig`,
 * with only `request_id` in the query string) and sends an `application/json`
 * body `{"params":{...}}` carrying either base64-encoded audio
 * (`source_type=1`) or an HTTP(S) URL (`source_type=0`).
 */
import * as http from "http";
import * as https from "https";
import { v4 as uuidv4 } from "uuid";
import { Credential, resolveHTTPEndpoint } from "../credential";
import { ASRError, ErrorCode } from "../errors";
import { sdkReportParams } from "../sdkinfo";
import {
  SOURCE_TYPE_DATA,
  SOURCE_TYPE_URL,
  SPEAKER_DIARIZATION_CLUSTER,
  SPEAKER_DIARIZATION_OFF,
  SPEAKER_DIARIZATION_VOICEPRINT,
  SpeakerRole,
  Word,
  buildAuthBlock,
  decodeFlatResponse,
  serverError,
} from "./wire";

export const FLASH_ENDPOINT = "https://asr.cloud-rtc.com";
/** Public audio size limit (100 MiB, before base64 encoding). */
export const FLASH_MAX_AUDIO_BYTES = 100 * 1024 * 1024;
/** Maximum byte length of the JSON body excluding the base64 data literal. */
export const FLASH_MAX_JSON_PARAMS_BYTES = 256 * 1024;
/** Maximum UTF-8 byte length of engine_model_type. */
export const FLASH_MAX_ENGINE_MODEL_TYPE_BYTES = 64;
/** Decode-time cap on speaker_roles entries (mirrors server). */
export const FLASH_MAX_SPEAKER_ROLES = 1000;
/** Decode-time cap on voiceprint_ids entries (mirrors server). */
export const FLASH_MAX_VOICEPRINT_IDS = 1000;

export interface FlashTranscribeRequest {
  engine_model_type: string;
  voice_format: string;
  url?: string;
  /** Raw audio bytes (base64-encoded internally by the SDK). */
  data?: Buffer;
  /** undefined selects server default 1; explicit 0 requests all channels. */
  first_channel_only?: number;
  /** 0 off, 1 anonymous speaker clustering, 3 voiceprint role auth. */
  speaker_diarization?: number;
  /** Expected number of speakers; 0 = auto detect. Requires speaker_diarization=1 or 3. */
  speaker_number?: number;
  /** Enrolled voiceprint IDs (only when speaker_diarization=3, max 1000). */
  voiceprint_ids?: string[];
  /** Temporary voiceprint roles (only when speaker_diarization=3, max 1000). */
  speaker_roles?: SpeakerRole[];
  hotword_id?: string;
  /** At most 128 word|weight entries; takes precedence over hotword_id. */
  hotword_list?: string;
  filter_dirty?: number;
  filter_modal?: number;
  filter_punc?: number;
  /** undefined selects server default 1; explicit 0 disables number conversion. */
  convert_num_mode?: number;
  word_info?: number;
  /** 0/default or 8000, only for PCM. */
  input_sample_rate?: number;
  /** PCM only: s16le (default) or u8. */
  sample_format?: string;
  language?: string;
}

export interface FlashSentence {
  text: string;
  start_time: number;
  end_time: number;
  /** undefined means absent; 0 is a valid speaker when diarization is on. */
  speaker_id?: number;
  /** Matched role name (speaker_roles) or enrolled speaker ID (voiceprint_ids) in mode 3. */
  speaker_role_name?: string;
  word_list?: Word[];
}

export interface FlashChannelResult {
  channel_id: number;
  text: string;
  sentence_list: FlashSentence[];
}

export interface FlashTranscribeResponse {
  code: number;
  message: string;
  request_id: string;
  audio_duration: number; // milliseconds
  flash_result: FlashChannelResult[];
}

export class FlashRecognizer {
  private credential: Credential;
  private endpoint = "";
  // Total timeout budget: up to 170s upload allowance for ~150MB JSON body
  // plus 600s max server proxy budget plus 5s margin.
  private timeout = 775000;

  constructor(credential: Credential) {
    this.credential = credential;
  }

  setEndpoint(endpoint: string): void {
    this.endpoint = endpoint;
  }

  setTimeout(timeout: number): void {
    this.timeout = timeout;
  }

  async recognizeData(
    data: Buffer,
    voiceFormat: string,
    engineModelType: string,
  ): Promise<FlashTranscribeResponse> {
    return this.recognize({ data, voice_format: voiceFormat, engine_model_type: engineModelType });
  }

  async recognizeURL(
    audioURL: string,
    voiceFormat: string,
    engineModelType: string,
  ): Promise<FlashTranscribeResponse> {
    return this.recognize({ url: audioURL, voice_format: voiceFormat, engine_model_type: engineModelType });
  }

  async recognize(req: FlashTranscribeRequest): Promise<FlashTranscribeResponse> {
    this.validate(req);
    const requestId = uuidv4();
    const auth = buildAuthBlock(this.credential, requestId);
    const payload = this.marshalJsonBody(req);
    const url = `${resolveHTTPEndpoint(this.endpoint, this.credential.site)}/v3/flash_transcribe?request_id=${encodeURIComponent(requestId)}`;
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const parsed = new URL(url);
      const transport = parsed.protocol === "https:" ? https : http;
      const request = transport.request(parsed, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": payload.byteLength,
          "X-TRTC-SdkAppId": auth.sdkappid,
          "X-TRTC-UserSig": auth.usersig,
        },
        timeout: this.timeout,
      }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk) => chunks.push(chunk));
        incoming.on("end", () => resolve({
          status: incoming.statusCode || 0,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
        incoming.on("error", reject);
      });
      request.on("timeout", () => request.destroy(new Error("request timed out")));
      request.on("error", reject);
      request.end(payload);
    }).catch((err) => {
      throw new ASRError(ErrorCode.CONNECT_FAILED, `http request failed: ${err}`);
    });
    const { status, body } = response;
    const data = decodeFlatResponse(body, status);
    const code = data.code ?? 0;
    if (code !== 0) {
      throw serverError(code, data.message || "", data.request_id || "");
    }
    return {
      code,
      message: data.message || "",
      request_id: data.request_id || "",
      audio_duration: data.audio_duration ?? 0,
      flash_result: (data.flash_result || []).map((channel: any) => ({
        channel_id: channel.channel_id ?? 0,
        text: channel.text || "",
        sentence_list: (channel.sentence_list || []).map((sentence: any) => ({
          text: sentence.text || "",
          start_time: sentence.start_time ?? 0,
          end_time: sentence.end_time ?? 0,
          ...(sentence.speaker_id !== undefined ? { speaker_id: sentence.speaker_id } : {}),
          ...(sentence.speaker_role_name !== undefined && sentence.speaker_role_name !== ""
            ? { speaker_role_name: sentence.speaker_role_name }
            : {}),
          ...(sentence.word_list !== undefined
            ? { word_list: sentence.word_list.map((w: any) => ({
                word: w.word || "", start_time: w.start_time ?? 0, end_time: w.end_time ?? 0,
              })) }
            : {}),
        })),
      })),
    };
  }

  private marshalJsonBody(req: FlashTranscribeRequest): Buffer {
    const params: Record<string, unknown> = {
      engine_model_type: req.engine_model_type,
      voice_format: req.voice_format.toLowerCase(),
    };
    let encodedData: string | undefined;
    if (req.data && req.data.length > 0) {
      params.source_type = SOURCE_TYPE_DATA;
      encodedData = req.data.toString("base64");
      params.data = encodedData;
      params.data_len = req.data.length;
    } else {
      params.source_type = SOURCE_TYPE_URL;
      params.url = req.url;
    }

    if (req.first_channel_only !== undefined) {
      params.first_channel_only = req.first_channel_only;
    }
    const diarization = req.speaker_diarization || 0;
    if (diarization !== 0) {
      params.speaker_diarization = diarization;
      if (req.speaker_number) {
        params.speaker_number = req.speaker_number;
      }
    }
    if (diarization === SPEAKER_DIARIZATION_VOICEPRINT) {
      if (req.voiceprint_ids && req.voiceprint_ids.length > 0) {
        params.voiceprint_ids = req.voiceprint_ids;
      }
      if (req.speaker_roles && req.speaker_roles.length > 0) {
        params.speaker_roles = req.speaker_roles.map((r) => ({
          role_name: r.role_name,
          audio_url: r.audio_url,
        }));
      }
    }
    if (req.hotword_id) params.hotword_id = req.hotword_id;
    if (req.hotword_list) params.hotword_list = req.hotword_list;
    if (req.filter_dirty) params.filter_dirty = req.filter_dirty;
    if (req.filter_modal) params.filter_modal = req.filter_modal;
    if (req.filter_punc) params.filter_punc = req.filter_punc;
    if (req.convert_num_mode !== undefined) {
      params.convert_num_mode = req.convert_num_mode;
    }
    if (req.word_info) params.word_info = req.word_info;
    if (req.input_sample_rate) params.input_sample_rate = req.input_sample_rate;
    if (req.sample_format) params.sample_format = req.sample_format;
    if (req.language) params.language = req.language;
    params.sdk_info = sdkReportParams();

    const payload = Buffer.from(JSON.stringify({ params }), "utf8");
    const dataLiteralBytes = encodedData ? encodedData.length + 2 : 0;
    if (payload.byteLength - dataLiteralBytes > FLASH_MAX_JSON_PARAMS_BYTES) {
      throw new ASRError(
        ErrorCode.INVALID_PARAM,
        "request body excluding data exceeds 256KB",
      );
    }
    return payload;
  }

  private validate(req: FlashTranscribeRequest): void {
    const invalid = (message: string): never => {
      throw new ASRError(ErrorCode.INVALID_PARAM, message);
    };
    if (!req) invalid("request is null");
    if (!req.engine_model_type) invalid("engine_model_type is required");
    if (Buffer.byteLength(req.engine_model_type, "utf8") > FLASH_MAX_ENGINE_MODEL_TYPE_BYTES) {
      invalid("engine_model_type exceeds 64 bytes");
    }
    const format = req.voice_format?.toLowerCase();
    if (!["wav", "pcm", "mp3", "m4a", "aac", "ogg-opus", "silk", "amr", "speex"].includes(format)) {
      invalid(`unsupported voice_format: ${req.voice_format}`);
    }
    if (req.data !== undefined && !Buffer.isBuffer(req.data)) invalid("data must be a Buffer");
    const hasData = !!req.data?.length;
    if (hasData === !!req.url) invalid("exactly one of data and url is required");
    if ((req.data?.length || 0) > FLASH_MAX_AUDIO_BYTES) invalid("audio data exceeds 100MB limit");
    if (req.url) {
      let parsed: URL;
      try { parsed = new URL(req.url); } catch { return invalid("url must be a valid http/https URL"); }
      if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname) {
        invalid("url must be a valid http/https URL");
      }
    }
    if (![undefined, 0, 1].includes(req.first_channel_only)) invalid("first_channel_only must be 0 or 1");
    const diarization = req.speaker_diarization || 0;
    if (req.first_channel_only === 0 && diarization !== 0) {
      invalid("first_channel_only=0 does not support speaker_diarization");
    }
    if (![
      SPEAKER_DIARIZATION_OFF,
      SPEAKER_DIARIZATION_CLUSTER,
      SPEAKER_DIARIZATION_VOICEPRINT,
    ].includes(diarization)) {
      invalid("speaker_diarization must be 0, 1 or 3");
    }
    const speakerNumber = req.speaker_number || 0;
    if (speakerNumber < 0) invalid("speaker_number must be >= 0");
    if (speakerNumber !== 0 && diarization === SPEAKER_DIARIZATION_OFF) {
      invalid("speaker_number requires speaker_diarization=1 or 3");
    }
    const roles = req.speaker_roles || [];
    const vpIds = req.voiceprint_ids || [];
    if (roles.length > FLASH_MAX_SPEAKER_ROLES) invalid("speaker_roles exceeds 1000 entries");
    if (vpIds.length > FLASH_MAX_VOICEPRINT_IDS) invalid("voiceprint_ids exceeds 1000 entries");
    if (diarization !== SPEAKER_DIARIZATION_VOICEPRINT && (roles.length > 0 || vpIds.length > 0)) {
      invalid("speaker_roles/voiceprint_ids require speaker_diarization=3");
    }
    if (diarization === SPEAKER_DIARIZATION_VOICEPRINT && roles.length === 0 && vpIds.length === 0) {
      invalid("speaker_diarization=3 requires voiceprint_ids or speaker_roles");
    }
    for (let i = 0; i < roles.length; i++) {
      const role = roles[i];
      if (!role || !role.role_name) invalid(`speaker_roles[${i}].role_name is empty`);
      let parsedRole: URL;
      try { parsedRole = new URL(role.audio_url); } catch { return invalid(`speaker_roles[${i}].audio_url is invalid`); }
      if (!["http:", "https:"].includes(parsedRole.protocol) || !parsedRole.hostname) {
        invalid(`speaker_roles[${i}].audio_url must be a valid http/https URL`);
      }
    }
    for (let i = 0; i < vpIds.length; i++) {
      if (!vpIds[i]) invalid(`voiceprint_ids[${i}] is empty`);
    }
    if (![undefined, 0, 1, 2].includes(req.word_info)) invalid("word_info must be 0, 1 or 2");
    for (const [name, value] of Object.entries({
      filter_dirty: req.filter_dirty, filter_modal: req.filter_modal, filter_punc: req.filter_punc,
    })) {
      if (![undefined, 0, 1, 2].includes(value)) invalid(`${name} must be 0, 1 or 2`);
    }
    if (![undefined, 0, 1].includes(req.convert_num_mode)) invalid("convert_num_mode must be 0 or 1");
    if ((req.input_sample_rate || 0) !== 0 && (req.input_sample_rate !== 8000 || format !== "pcm")) {
      invalid("input_sample_rate only supports 8000 with voice_format=pcm");
    }
    if (req.sample_format && (format !== "pcm" || !["s16le", "u8"].includes(req.sample_format))) {
      invalid("sample_format only supports s16le or u8 with voice_format=pcm");
    }
    if (req.hotword_list && req.hotword_list.split(",").length > 128) {
      invalid("hotword_list exceeds 128 entries");
    }
  }
}
