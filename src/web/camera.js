// アプリ内カメラ（ブラウザ側）
//
// getUserMedia でカメラの映像を表示し、シャッターを押したら写真にする。
// 写真として撮れる端末（ImageCapture の takePhoto。Android の Chrome、iPhone の iOS 18.4 以降など）は、
// カメラの写真の仕組みで撮る（動画の1コマより細かく、暗い所にも強い）。撮れなければ、映像の1コマを使う。
// 画面の向きを固定していなければ、映像は端末の向きに合わせて回るので、撮った写真もその向きになる。

import { MAX_SOURCE_LONG_SIDE, fitLongSide } from '../core/layout.js';
import { applyBrightness } from '../core/color.js';
import { detectCorners } from './detect-image.js';
import { videoRegionToPhoto } from './zoom.js';

/** カメラを使えないときのエラー。reason は画面に出す説明 */
export class CameraError extends Error {
  constructor(reason, cause) {
    super(reason);
    this.name = 'CameraError';
    this.cause = cause;
  }
}

/** この環境でアプリ内カメラを試せるか（https でないと使えない） */
export function cameraSupported() {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function';
}

/**
 * 背面カメラを開いて、video に映す。
 * @returns {Promise<MediaStream>}
 */
export async function startCamera(video) {
  if (!cameraSupported()) {
    throw new CameraError('このブラウザでは、アプリ内のカメラを使えません');
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        // できるだけ高い解像度で（書類の文字を読めるように）
        width: { ideal: 3840 },
        height: { ideal: 2160 },
      },
    });
  } catch (error) {
    throw new CameraError(describeCameraError(error), error);
  }
  video.srcObject = stream;
  video.muted = true;
  video.setAttribute('playsinline', '');
  try {
    await video.play();
  } catch (error) {
    stopCamera(stream, video);
    throw new CameraError('カメラの映像を表示できませんでした', error);
  }
  return stream;
}

/** カメラを止める（電池とプライバシーのため、使わないときは必ず止める） */
export function stopCamera(stream, video) {
  for (const track of stream?.getTracks() ?? []) track.stop();
  if (video) video.srcObject = null;
}

const PHOTO_TIMEOUT = 5000; // 写真として撮るのを待つ時間（ミリ秒）。過ぎたら映像の1コマを使う
let stillUnavailable = false; // 写真として撮れなかったら、それからは映像の1コマを使う

/** この端末で、写真として撮る仕組み（ImageCapture）を試せるか */
export function stillCaptureSupported() {
  return typeof ImageCapture === 'function' && !stillUnavailable;
}

/**
 * カメラの写真の仕組みで1枚撮る。撮れないとき・映像より粗いときは null（映像の1コマを使う）。
 * @returns {Promise<ImageBitmap|null>}
 */
async function takeStill(video) {
  if (!stillCaptureSupported()) return null;
  const track = video.srcObject?.getVideoTracks?.()[0];
  if (!track || track.readyState !== 'live') return null;
  let timer;
  try {
    const blob = await Promise.race([
      new ImageCapture(track).takePhoto(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('写真として撮るのに時間がかかりすぎました')), PHOTO_TIMEOUT);
      }),
    ]);
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    // 映像より粗い写真しか撮れない端末では、映像の1コマの方がよい
    if (bitmap.width * bitmap.height < video.videoWidth * video.videoHeight * 1.1) {
      bitmap.close();
      return null;
    }
    return bitmap;
  } catch (error) {
    console.warn(error);
    stillUnavailable = true;
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 写真（JPEG）を撮る。長辺は元データの上限までに縮小する。
 * 写真として撮れればそれを使い、画面に映っていた範囲（デジタルズームのときは見えていた範囲）だけを残す。
 * @param {HTMLVideoElement} video
 * @param {{ brightness?: number, region?: {sx: number, sy: number, sw: number, sh: number} }} [options]
 *   brightness は明るさの倍率（1 でそのまま）。region は切り取る範囲（デジタルズームのとき、画面に見えている範囲。映像のピクセル座標）
 * @returns {Promise<{blob: Blob, width: number, height: number, corners: object[]|null, still: boolean}>}
 *   still は写真として撮れたか
 */
export async function captureFrame(video, { brightness = 1, region } = {}) {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (!width || !height) throw new Error('カメラの準備ができていません');
  let source = video;
  let r = region ?? { sx: 0, sy: 0, sw: width, sh: height };
  const still = await takeStill(video);
  if (still) {
    const mapped = videoRegionToPhoto(region, width, height, still.width, still.height);
    if (mapped) {
      source = still;
      r = mapped;
    } else {
      still.close();
    }
  }
  try {
    const size = fitLongSide(r.sw, r.sh, MAX_SOURCE_LONG_SIDE);
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: brightness !== 1 });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, r.sx, r.sy, r.sw, r.sh, 0, 0, size.width, size.height);
    // 明るさを変えるときは、描いた写真の色を調整する
    if (brightness !== 1) {
      const image = ctx.getImageData(0, 0, size.width, size.height);
      applyBrightness(image, brightness);
      ctx.putImageData(image, 0, 0);
    }
    // 書類の四隅を探しておく（見つかれば、ページに4点補正を自動でかける）
    const corners = detectCorners(canvas, size.width, size.height);
    try {
      const blob = await new Promise((resolve, reject) => {
        canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('写真を作れませんでした'))), 'image/jpeg', 0.92);
      });
      return { blob, width: size.width, height: size.height, corners, still: source !== video };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    if (source !== video) source.close();
  }
}

/**
 * カメラ自体がズームできるか。できるときはその範囲を返す（できなければ null）。
 * Android の Chrome など、対応している機種だけで使える。
 */
export function zoomCapability(stream) {
  const track = stream?.getVideoTracks?.()[0];
  const zoom = track?.getCapabilities?.().zoom;
  if (!zoom || !(zoom.max > zoom.min)) return null;
  return { min: zoom.min, max: zoom.max };
}

/** ライト（トーチ）をつけられるか。Android の Chrome や、iPhone の新しい Safari など */
export function torchCapability(stream) {
  const track = stream?.getVideoTracks?.()[0];
  return track?.getCapabilities?.().torch === true;
}

/** ライトをつける・消す */
export function applyTorch(stream, on) {
  const track = stream?.getVideoTracks?.()[0];
  return track.applyConstraints({ advanced: [{ torch: on }] });
}

/** カメラ自体のズームを変える */
export function applyCameraZoom(stream, value) {
  const track = stream?.getVideoTracks?.()[0];
  return track.applyConstraints({ advanced: [{ zoom: value }] });
}

function describeCameraError(error) {
  switch (error?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'カメラの使用が許可されていません。ブラウザの設定で許可するか、端末のカメラで撮ってください';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'カメラが見つかりませんでした';
    case 'NotReadableError':
    case 'AbortError':
      return 'カメラを開けませんでした。ほかのアプリがカメラを使っていないか確認してください';
    default:
      return 'カメラを開けませんでした';
  }
}
