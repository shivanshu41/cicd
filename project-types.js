#!/usr/bin/env node

/**
 * ==============================================================================
 * DUNLIN CI/CD - PROJECT TYPE REGISTRY & AUTO-DETECTION
 * ==============================================================================
 *
 * Central registry for detecting and describing supported project types.
 * Currently supported:
 *   - containerized      (Docker Compose / Dockerfile based projects)
 *   - non-containerized  (Native / PM2 / Node.js / static build projects)
 *
 * EXTENSIBILITY:
 * To introduce a new project type in the future (e.g. "serverless", "kubernetes"):
 *   1. Add an entry to `PROJECT_TYPES` below with `id`, `label`, `aliases`,
 *      `description`, `requiresDocker`, and `detect(rootDir, context)`.
 *   2. Add a corresponding handler in `run-cicd.js` / `start-server-pm2.js`.
 *   3. Update `scripts/README.md` with the new type's detection rules and options.
 * ==============================================================================
 */

const fs = require('fs');
const path = require('path');

const COMPOSE_CANDIDATES = [
  'docker-compose.yml',
  'docker-compose.prod.yml',
  'docker-compose.yaml',
  'compose.yaml',
  'compose.yml'
];

const DOCKERFILE_CANDIDATES = [
  'Dockerfile',
  'Dockerfile.prod',
  'Dockerfile.frontend',
  'Dockerfile.dev'
];

const NON_CONTAINER_MARKERS = [
  'package.json',
  'ecosystem.config.js',
  'ecosystem.config.cjs',
  'requirements.txt',
  'pyproject.toml',
  'go.mod',
  'Cargo.toml',
  'pom.xml',
  'build.gradle',
  'index.html'
];

const NON_CONTAINER_SERVICE_KEYS = [
  'cwd',
  'dir',
  'root',
  'installCmd',
  'buildCmd',
  'startCmd',
  'entry',
  'serveDir',
  'outputDir',
  'pm2Name'
];

const STATIC_DIR_CANDIDATES = ['dist', 'build', 'out', 'public'];
const ENTRY_FILE_CANDIDATES = ['server.js', 'index.js', 'app.js', 'main.js', 'dist/server.js', 'dist/index.js'];

function findFirstExisting(dir, candidates) {
  for (const name of candidates) {
    const full = path.join(dir, name);
    if (fs.existsSync(full)) {
      return name;
    }
  }
  return null;
}

function getServiceCwd(service) {
  if (!service) return '.';
  return (service.cwd || service.dir || service.root || '.').trim() || '.';
}

function readPackageJson(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (_) {
    return null;
  }
}

function detectContainerSignals(rootDir, context = {}) {
  const services = Array.isArray(context.services) ? context.services : [];

  // Prefer the compose file for the active deployEnv if provided
  const preferredCompose = context.deployEnv === 'prod'
    ? ['docker-compose.prod.yml', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yaml', 'compose.yml']
    : COMPOSE_CANDIDATES;

  const rootCompose = findFirstExisting(rootDir, preferredCompose);
  if (rootCompose) {
    return {
      detected: true,
      reason: `Found Docker Compose manifest: ${rootCompose}`,
      meta: { composeFile: rootCompose }
    };
  }

  const rootDockerfile = findFirstExisting(rootDir, DOCKERFILE_CANDIDATES);
  if (rootDockerfile) {
    return {
      detected: true,
      reason: `Found Dockerfile in repository root: ${rootDockerfile}`,
      meta: { dockerfile: rootDockerfile }
    };
  }

  for (const svc of services) {
    const relCwd = getServiceCwd(svc);
    const svcDir = path.resolve(rootDir, relCwd);
    if (!fs.existsSync(svcDir)) continue;
    const svcDockerfile = findFirstExisting(svcDir, DOCKERFILE_CANDIDATES);
    if (svcDockerfile) {
      return {
        detected: true,
        reason: `Found Dockerfile for service "${svc.key || svc.service}" at ${path.posix.join(relCwd.replace(/\\/g, '/'), svcDockerfile)}`,
        meta: { dockerfile: path.posix.join(relCwd.replace(/\\/g, '/'), svcDockerfile) }
      };
    }
  }

  return { detected: false };
}

function detectNonContainerSignals(rootDir, context = {}) {
  const services = Array.isArray(context.services) ? context.services : [];

  // Explicit non-containerized service fields in cicd.services.json
  for (const svc of services) {
    const matchedKey = NON_CONTAINER_SERVICE_KEYS.find(
      k => svc[k] !== undefined && svc[k] !== null && String(svc[k]).trim() !== ''
    );
    if (matchedKey) {
      return {
        detected: true,
        reason: `Service "${svc.key || svc.service}" defines native runtime field "${matchedKey}"`,
        meta: { serviceKey: svc.key || svc.service, field: matchedKey }
      };
    }
  }

  // Root-level native project manifests
  const rootMarker = findFirstExisting(rootDir, NON_CONTAINER_MARKERS);
  if (rootMarker) {
    return {
      detected: true,
      reason: `Found native project manifest in repository root: ${rootMarker}`,
      meta: { marker: rootMarker }
    };
  }

  // Service-directory native manifests
  for (const svc of services) {
    const relCwd = getServiceCwd(svc);
    const svcDir = path.resolve(rootDir, relCwd);
    if (!fs.existsSync(svcDir)) continue;
    const svcMarker = findFirstExisting(svcDir, NON_CONTAINER_MARKERS);
    if (svcMarker) {
      return {
        detected: true,
        reason: `Found native project manifest for service "${svc.key || svc.service}" at ${path.posix.join(relCwd.replace(/\\/g, '/'), svcMarker)}`,
        meta: { marker: path.posix.join(relCwd.replace(/\\/g, '/'), svcMarker) }
      };
    }
  }

  return { detected: false };
}

/**
 * Ordered registry of supported project types.
 * Auto-detection evaluates entries in order; explicit overrides always win.
 */
const PROJECT_TYPES = [
  {
    id: 'containerized',
    label: 'Containerized',
    aliases: ['container', 'docker', 'docker-compose', 'docker_compose', 'compose'],
    description: 'Docker Compose / Dockerfile stack deployed via containers.',
    requiresDocker: true,
    detect: detectContainerSignals
  },
  {
    id: 'non-containerized',
    label: 'Non-Containerized',
    aliases: ['non_containerized', 'noncontainerized', 'native', 'bare-metal', 'bare_metal', 'pm2', 'node', 'static'],
    description: 'Native application or static site deployed directly on host via PM2.',
    requiresDocker: false,
    detect: detectNonContainerSignals
  }
];

function getSupportedProjectTypes() {
  return PROJECT_TYPES.map(t => t.id);
}

function getProjectTypeDefinition(typeId) {
  return PROJECT_TYPES.find(t => t.id === typeId) || null;
}

function normalizeProjectType(raw) {
  if (raw === undefined || raw === null) return null;
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized || normalized === 'auto') return null;

  for (const def of PROJECT_TYPES) {
    if (def.id === normalized || def.aliases.includes(normalized)) {
      return def.id;
    }
  }
  return normalized;
}

/**
 * Resolve project type via explicit override (CLI > env > .env.cicd) or auto-detection.
 *
 * @param {string} rootDir
 * @param {object} env        Merged env (cicdEnv + process.env)
 * @param {object} cliFlags   Parsed CLI flags
 * @param {object} context    { services, deployEnv }
 * @returns {{ type: string, label: string, source: string, reason: string, meta: object, requiresDocker: boolean, definition: object }}
 */
function detectProjectType(rootDir, env = {}, cliFlags = {}, context = {}) {
  const cliRaw = cliFlags['project-type'] !== undefined ? cliFlags['project-type'] : cliFlags.type;
  const envRaw = env.PROJECT_TYPE;

  let explicitRaw = null;
  let source = 'auto';

  if (cliRaw !== undefined && cliRaw !== true && String(cliRaw).trim().toLowerCase() !== 'auto') {
    explicitRaw = cliRaw;
    source = 'cli';
  } else if (envRaw !== undefined && String(envRaw).trim() !== '' && String(envRaw).trim().toLowerCase() !== 'auto') {
    explicitRaw = envRaw;
    source = 'env';
  }

  if (explicitRaw !== null) {
    const normalized = normalizeProjectType(explicitRaw);
    const def = getProjectTypeDefinition(normalized);
    if (!def) {
      const supported = getSupportedProjectTypes().join(', ');
      throw new Error(
        `Unsupported project type "${explicitRaw}". Currently supported types: ${supported}. ` +
        `Use PROJECT_TYPE=auto (default) to auto-detect, or set one of the supported values. ` +
        `(More project types will be added in future releases.)`
      );
    }
    return {
      type: def.id,
      label: def.label,
      source,
      reason: source === 'cli' ? `Explicit CLI override (--project-type=${explicitRaw})` : `Explicit env override (PROJECT_TYPE=${explicitRaw})`,
      meta: {},
      requiresDocker: def.requiresDocker,
      definition: def
    };
  }

  for (const def of PROJECT_TYPES) {
    const result = def.detect(rootDir, context);
    if (result && result.detected) {
      return {
        type: def.id,
        label: def.label,
        source: 'auto',
        reason: result.reason,
        meta: result.meta || {},
        requiresDocker: def.requiresDocker,
        definition: def
      };
    }
  }

  const supported = getSupportedProjectTypes().join(', ');
  throw new Error(
    `Could not auto-detect project type in "${rootDir}". ` +
    `Currently supported types: ${supported}. ` +
    `Add a Docker Compose file / Dockerfile (containerized), a package.json / runtime manifest (non-containerized), ` +
    `or set PROJECT_TYPE explicitly in .env.cicd or via --project-type=<type>.`
  );
}

/**
 * Derive a concrete runtime plan for a single non-containerized service.
 * Inspects local files under `rootDir` when available so dry-runs and PM2
 * startup share the exact same resolution logic.
 */
function resolveNonContainerizedServicePlan(rootDir, service, deployEnv = 'dev', appPrefix = '') {
  const relCwd = getServiceCwd(service).replace(/\\/g, '/');
  const absCwd = path.resolve(rootDir, relCwd);
  const pkg = readPackageJson(absCwd);
  const scripts = (pkg && pkg.scripts) || {};

  const prefix = appPrefix || path.basename(rootDir).replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const pm2Name = service.pm2Name || `${prefix}-${service.key}`;

  // Install command
  let installCmd = service.installCmd || null;
  if (!installCmd && pkg) {
    const hasLockfile = fs.existsSync(path.join(absCwd, 'package-lock.json'));
    installCmd = hasLockfile ? 'npm ci' : 'npm install';
  }

  // Build command
  let buildCmd = service.buildCmd !== undefined ? (service.buildCmd || null) : null;
  if (service.buildCmd === undefined && scripts.build) {
    buildCmd = 'npm run build';
  }

  // Start strategy: explicit startCmd > serveDir > entry > auto-detected from package.json / files
  let startCmd = service.startCmd || null;
  let entry = service.entry || null;
  let serveDir = service.serveDir || service.outputDir || null;
  let spa = service.spa !== undefined ? Boolean(service.spa) : true;
  let mode = 'custom';

  if (startCmd) {
    mode = 'command';
  } else if (serveDir) {
    mode = 'static';
  } else if (entry) {
    mode = 'entry';
  } else if (pkg) {
    if (scripts.start) {
      startCmd = 'npm run start';
      mode = 'command';
    } else if (pkg.main && fs.existsSync(path.join(absCwd, pkg.main))) {
      entry = pkg.main;
      mode = 'entry';
    } else {
      const detectedEntry = findFirstExisting(absCwd, ENTRY_FILE_CANDIDATES);
      if (detectedEntry) {
        entry = detectedEntry;
        mode = 'entry';
      } else if (buildCmd) {
        // Likely a static SPA build (Vite / CRA / Webpack)
        const existingStatic = findFirstExisting(absCwd, STATIC_DIR_CANDIDATES);
        serveDir = existingStatic || 'dist';
        mode = 'static';
      } else {
        const existingStatic = findFirstExisting(absCwd, STATIC_DIR_CANDIDATES);
        if (existingStatic) {
          serveDir = existingStatic;
          mode = 'static';
        }
      }
    }
  } else {
    const detectedEntry = findFirstExisting(absCwd, ENTRY_FILE_CANDIDATES);
    if (detectedEntry) {
      entry = detectedEntry;
      mode = 'entry';
    } else {
      const existingStatic = findFirstExisting(absCwd, STATIC_DIR_CANDIDATES);
      if (existingStatic) {
        serveDir = existingStatic;
        mode = 'static';
      } else if (fs.existsSync(path.join(absCwd, 'index.html'))) {
        serveDir = '.';
        mode = 'static';
      }
    }
  }

  return {
    key: service.key,
    name: service.name,
    port: service.port,
    pm2Name,
    cwd: relCwd,
    installCmd,
    buildCmd,
    mode,
    startCmd,
    entry,
    serveDir,
    spa,
    healthPath: service.healthPath || '',
    envFile: service.envFile || ''
  };
}

/**
 * Resolve a friendly single-service fallback for non-containerized repos
 * that have no `cicd.services.json` and no inline `SERVICES`.
 */
function discoverDefaultNonContainerService(rootDir, env = {}) {
  const pkg = readPackageJson(rootDir);
  if (!pkg) return null;

  const port = parseInt(env.WEB_PORT || env.APP_PORT || env.API_PORT || env.PORT || 3000, 10);
  const name = pkg.name || path.basename(rootDir) || 'App';
  return {
    service: 'app',
    name,
    port: isNaN(port) ? 3000 : port,
    subdomain: env.APP_SUBDOMAIN || 'app',
    isApex: true,
    cwd: '.',
    enabled: true
  };
}

module.exports = {
  PROJECT_TYPES,
  COMPOSE_CANDIDATES,
  DOCKERFILE_CANDIDATES,
  NON_CONTAINER_MARKERS,
  getSupportedProjectTypes,
  getProjectTypeDefinition,
  normalizeProjectType,
  detectProjectType,
  resolveNonContainerizedServicePlan,
  discoverDefaultNonContainerService,
  getServiceCwd
};
