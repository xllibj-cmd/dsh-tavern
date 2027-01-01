/*
 * Header-only sharp replacement for DSH Tavern's HarmonyOS phone host.
 * Image-header parsing is copied from fellow99/dsh-desktop-ark (MIT); pixel
 * operations intentionally fail because no host image bridge is installed yet.
 */
import { readImageMetadata, ImageHeaderError } from './image.js';

export class SharpPipeline {
  constructor(data, options = {}) {
    this.data = data;
    this.options = options;
    this.operations = [];
    this.outputFormat = null;
    this.outputOptions = {};
  }

  metadata() {
    try {
      return Promise.resolve(readImageMetadata(this.data));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  rotate(angle) {
    if (angle !== undefined && angle !== 0) {
      return Promise.reject(new Error('HOST_IMAGE_ROTATION_UNAVAILABLE'));
    }
    return this;
  }

  resize(options = {}) {
    if (options.fit !== undefined && options.fit !== 'inside') {
      throw new Error('HOST_IMAGE_RESIZE_UNAVAILABLE');
    }
    return this;
  }

  toColourspace(space) {
    if (space !== 'srgb') throw new Error('HOST_IMAGE_COLOURSPACE_UNAVAILABLE');
    return this;
  }

  webp(options = {}) {
    this.outputFormat = 'webp';
    this.outputOptions = options;
    return this;
  }
  jpeg(options = {}) {
    this.outputFormat = 'jpeg';
    this.outputOptions = options;
    return this;
  }
  png(options = {}) {
    this.outputFormat = 'png';
    this.outputOptions = options;
    return this;
  }
  ensureAlpha() {
    return this;
  }
  raw() {
    return this;
  }

  clone() {
    const copy = new SharpPipeline(this.data, { ...this.options });
    copy.operations = [...this.operations];
    copy.outputFormat = this.outputFormat;
    copy.outputOptions = { ...this.outputOptions };
    return copy;
  }

  async toBuffer() {
    throw new Error('HOST_IMAGE_NORMALIZE_UNAVAILABLE');
  }
}

export default function sharp(data, options) {
  return new SharpPipeline(data, options);
}
sharp.concurrency = () => 1;
sharp.cache = () => ({ memory: {}, files: {}, items: {} });

export function sharpFactory(data, options) {
  return new SharpPipeline(data, options);
}

export { ImageHeaderError, readImageMetadata };
export const SHIM_MARKER = 'DSH_TAVERN_SHIM sharp-header-only';
