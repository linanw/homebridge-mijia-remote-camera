import { runtimeManifestHash } from '../../lib/runtime-assets.mjs';

export function hasSupportedNativeRuntime() {
  try {
    runtimeManifestHash();
    return true;
  } catch (error) {
    if (error.reason === 'unsupported_platform') return false;
    throw error;
  }
}
