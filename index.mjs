import { PLUGIN_NAME, PLATFORM_NAME } from './lib/platform.mjs';
import { MijiaPlatform } from './lib/unified-platform.mjs';
export default api => api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, MijiaPlatform);
