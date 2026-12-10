// Turntable video encoding with WebCodecs: H.264 in MP4 where the system has an encoder, else VP9 in WebM.
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4Target } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmTarget } from 'webm-muxer';

async function pickCodec(width, height, fps, bitrate) {
  if (typeof VideoEncoder === 'undefined') throw new Error('Video encoding is not available on this system.');
  const candidates = [
    { container: 'mp4', codec: 'avc1.640033', muxCodec: 'avc' },
    { container: 'mp4', codec: 'avc1.4d0033', muxCodec: 'avc' },
    { container: 'webm', codec: 'vp09.00.40.08', muxCodec: 'V_VP9' },
    { container: 'webm', codec: 'vp8', muxCodec: 'V_VP8' },
  ];
  for (const c of candidates) {
    const config = { codec: c.codec, width, height, bitrate, framerate: fps };
    try {
      const sup = await VideoEncoder.isConfigSupported(config);
      if (sup.supported) return { ...c, config };
    } catch {
      /* try next */
    }
  }
  throw new Error('No supported video codec found.');
}

/**
 * Encode frames produced by `render(onFrame)`; render must call onFrame(canvas, index) for each frame.
 * Returns { data: Uint8Array, ext: 'mp4' | 'webm' }.
 */
export async function encodeVideo({ width, height, fps, render }) {
  const bitrate = Math.round(width * height * fps * 0.12);
  const choice = await pickCodec(width, height, fps, bitrate);
  let muxer;
  if (choice.container === 'mp4') {
    muxer = new Mp4Muxer({ target: new Mp4Target(), video: { codec: choice.muxCodec, width, height, frameRate: fps }, fastStart: 'in-memory' });
  } else {
    muxer = new WebmMuxer({ target: new WebmTarget(), video: { codec: choice.muxCodec, width, height, frameRate: fps } });
  }
  let error = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => (error = e),
  });
  encoder.configure(choice.config);
  const frameUs = 1e6 / fps;
  await render(async (canvas, i) => {
    if (error) throw error;
    const frame = new VideoFrame(canvas, { timestamp: Math.round(i * frameUs), duration: Math.round(frameUs) });
    encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
    frame.close();
    // Keep the encoder queue short so memory stays bounded.
    while (encoder.encodeQueueSize > 4) await new Promise((r) => setTimeout(r, 5));
  });
  await encoder.flush();
  encoder.close();
  if (error) throw error;
  muxer.finalize();
  return { data: new Uint8Array(muxer.target.buffer), ext: choice.container };
}
