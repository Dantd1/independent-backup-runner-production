// One total upload envelope includes both the capture and its health receipt.
export const TOTAL_CAPTURE_UPLOAD_BYTES = 64 * 1048576;
export const CAPTURE_HEALTH_UPLOAD_BYTES = 65536;
export const CAPTURE_PAYLOAD_UPLOAD_BYTES = TOTAL_CAPTURE_UPLOAD_BYTES -
  CAPTURE_HEALTH_UPLOAD_BYTES;
