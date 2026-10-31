/**
 * Dedicated environment loader for the ONDC plugin.
 * Loads the plugin's own .env file into process.env so plugin settings
 * (including MetaConsole AI keys) live separately from the host website's .env.
 *
 * Lookup order:
 *  1. backend/src/plugins/ondc/.env (or <pluginDir>/.env)
 *  2. <cwd>/.env.ondc
 *  3. <cwd>/src/plugins/ondc/.env
 *  4. <cwd>/backend/src/plugins/ondc/.env
 */
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');

let loadedPath = null;

const resolvePluginEnvPath = () => {
  const pluginDir = path.resolve(__dirname);
  const candidates = [
    path.join(pluginDir, '.env'),
    path.resolve(process.cwd(), '.env.ondc'),
    path.resolve(process.cwd(), 'src', 'plugins', 'ondc', '.env'),
    path.resolve(process.cwd(), 'backend', 'src', 'plugins', 'ondc', '.env')
  ];

  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  // Default path for creating or editing the plugin env
  return path.join(pluginDir, '.env');
};

const getPluginEnvPath = () => resolvePluginEnvPath();

const loadPluginEnv = () => {
  const envPath = resolvePluginEnvPath();
  if (fs.existsSync(envPath)) {
    try {
      const parsed = dotenv.parse(fs.readFileSync(envPath));
      for (const [k, v] of Object.entries(parsed)) {
        const val = String(v || '').trim();
        // Set if file has a non-empty value, or if process.env doesn't have it yet
        if (val !== '' || process.env[k] === undefined) {
          process.env[k] = val;
        }
      }
      loadedPath = envPath;
    } catch (e) {
      console.warn(`[ondc.env] Failed to load ${envPath}: ${e.message}`);
    }
  }
  return envPath;
};

// Load immediately on require
loadPluginEnv();

const readPluginEnvFile = () => {
  const envPath = resolvePluginEnvPath();
  try {
    if (fs.existsSync(envPath)) {
      return { found: true, path: envPath, values: dotenv.parse(fs.readFileSync(envPath)) };
    }
  } catch {}
  return { found: false, path: envPath, values: {} };
};

module.exports = {
  getPluginEnvPath,
  loadPluginEnv,
  readPluginEnvFile
};
