#!/usr/bin/env node

/**
 * Intent Detector Module
 *
 * Provides heuristic rules to translate natural language queries into structured search intent.
 * Analyzes user input to determine search type, filters, and preferences.
 */

/**
 * Detect intent from a natural language query
 * 
 * @param {string} query - The natural language search query
 * @returns {Object} Structured search intent with type, filters, and preferences
 */
function detectIntent(query) {
  const normalizedQuery = query.trim().toLowerCase();
  
  // Initialize intent structure
  const intent = {
    originalQuery: query,
    type: 'search', // Default type
    query: normalizedQuery,
    filters: {},
    preferences: {}
  };
  
  // Detect search type based on keywords
  intent.type = detectSearchType(normalizedQuery);
  
  // Extract filters based on query patterns
  intent.filters = extractFilters(normalizedQuery, intent.type);
  
  // Extract preferences (limit, sort, etc.)
  intent.preferences = extractPreferences(normalizedQuery);
  
  // For search types, extract the actual search terms
  if (intent.type === 'search') {
    intent.query = extractSearchTerms(normalizedQuery, intent.filters);
  }
  
  return intent;
}

/**
 * Detect the type of search based on query keywords
 * 
 * @param {string} query - Normalized query string
 * @returns {string} The detected search type
 */
function detectSearchType(query) {
  const searchTypePatterns = {
    'tags': /\b(tags|tag|etichette|etichetta|categoria|categorie)\b/,
    'type': /\b(type|tipo|tipologia|tipologie|categoria|categoría)\b/,
    'language': /\b(language|lingua|linguaggio|lang|langue)\b/,
    'project': /\b(project|progetto|progetti|cross-project|cross project)\b/,
    'exact': /^\s*["'].*["']\s*$/, // Quoted string
    'prefix': /\b(for|prefix|prefisso|prefixe)\b/,
    'contains': /\b(contains|contiene|includes|include)\b/,
    'starts': /\b(starts|inizi|comincia|begin)\b/,
    'fuzzy': /\b(fuzzy|approssimativo|similare|fuzzi)\b/,
    // Code placement patterns — documentation takes priority over config when both match
    'documentation': /\b(documentation|documentazione|docs|wiki|manuale)\b/,
    'script': /\b(cli|command|script|scripting|esecuzione)\b/,
    'utility': /\b(utility|helper|aiuto|help|funzione|function|libreria|librerie)\b/,
    'component': /\b(component|componente|ui|interface|interfaccia|widget)\b/,
    'test': /\b(test|testing|prove|testare|suite|test suite)\b/,
    'config': /\b(config|configuration|configurazione|settings|impostazioni)\b/,
    'snippet': /\b(snippet|pezzo|tratto|porzione)\b/,
    'example': /\b(example|esempio|esempi|sample|campioni|demo)\b/
  };
  
  for (const [type, pattern] of Object.entries(searchTypePatterns)) {
    if (pattern.test(query)) {
      return type;
    }
  }
  
  return 'search';
}

/**
 * Extract filters from the query
 * 
 * @param {string} query - Normalized query string
 * @param {string} searchType - The detected search type
 * @returns {Object} Object containing filter key-value pairs
 */
function extractFilters(query, searchType) {
  const filters = {};
  
  // Extract language filter
  const langPatterns = {
    'javascript': /\b(javascript|js|js\.|\.js)\b/,
    'typescript': /\b(typescript|ts|\.ts)\b/,
    'python': /\b(python|py|\.py)\b/,
    'go': /\b(go|golang|\.go)\b/,
    'rust': /\b(rust|rs|\.rs)\b/,
    'java': /\b(java|\.java)\b/,
    'cpp': /(?<!\w)(c\+\+|cpp|\.cpp|\.cc)(?!\+)/,
    'c#': /c#|c\#|\.cs(?![a-zA-Z0-9_])/,
    'c': /\bc\b|\.c\b/,
    'ruby': /\b(ruby|rb|\.rb)\b/,
    'php': /\b(php|\.php)\b/,
    'html': /\b(html|\.html|\.htm)\b/,
    'css': /\b(css|\.css)\b/,
    'sql': /\b(sql|\.sql)\b/,
    'json': /\b(json|\.json)\b/,
    'yaml': /\b(yaml|yml|\.yaml|\.yml)\b/,
    'markdown': /\b(markdown|md|\.md)\b/,
    'shell': /\b(shell|bash|sh|\.sh)\b/,
    'docker': /\b(docker|dockerfile|\.dockerfile)\b/,
    'other': /\b(other|altro|diverso)\b/
  };
  
  for (const [lang, pattern] of Object.entries(langPatterns)) {
    if (pattern.test(query)) {
      filters.language = lang;
      break;
    }
  }
  
  // Extract type filter
  const typePatterns = {
    'snippet': /\bsnippet\b/,
    'config': /\b(config|configuration|configurazione)\b/,
    'example': /\b(example|esempio|esempi|sample|campione|campioni)\b/,
    'template': /\b(template|modello|modelli)\b/,
    'documentation': /\b(documentation|documentazione|docs)\b/,
    'code': /\b(code|codice)\b/,
    'script': /\b(script|scripting)\b/,
    'utility': /\b(utility|utilità|utils)\b/,
    'helper': /\b(helper|aiuto|help)\b/,
    'library': /\b(library|libreria|librerie|lib)\b/,
    'framework': /\b(framework|frameworks|cornice|cornici)\b/,
    'tool': /\b(tool|strumento|strumenti)\b/,
    'test': /\b(test|testing|prove|testare)\b/,
    'build': /\b(build|costruzione|compilazione|builds)\b/,
    'deploy': /\b(deploy|deployment|deployment|deployments|distribuzione|distribuzioni)\b/,
    'ci': /\b(ci|cd|continuous integration|continuous deployment|integrazione continua|distribuzione continua)\b/,
    'docker': /\b(docker|container|containers|containerizzazione|containerizzazione)\b/,
    'database': /\b(database|db|sql|nosql|data|dati)\b/,
    'api': /\b(api|rest|graphql|grpc|endpoint)\b/,
    'frontend': /\b(frontend|front-end|interface|interfaccia|ui|ux)\b/,
    'backend': /\b(backend|back-end|server|server-side|lato server)\b/,
    'devops': /\b(devops|dev-ops)\b/,
    'security': /\b(security|sicurezza|protezione|security|safeguard|safeguards)\b/,
    'performance': /\b(performance|prestazioni|performance|optimization|ottimizzazione)\b/,
    'other': /\b(other|altro|diverso|generico|generic)\b/
  };
  
  for (const [type, pattern] of Object.entries(typePatterns)) {
    if (pattern.test(query)) {
      filters.type = type;
      break;
    }
  }
  
  // Extract tag filters
  const tagPatterns = {
    'react': /\b(react|react\.js|@react)\b/,
    'vue': /\b(vue|vue\.js|@vue)\b/,
    'angular': /\b(angular|@angular)\b/,
    'next': /\b(next|next\.js|@next)\b/,
    'svelte': /\b(svelte|@svelte)\b/,
    'express': /\b(express|@express)\b/,
    'nest': /\b(nest|@nestjs)\b/,
    'fastapi': /\b(fastapi|fastapi)\b/,
    'django': /\b(django|@django)\b/,
    'flask': /\b(flask|@flask)\b/,
    'pytest': /\b(pytest|@pytest)\b/,
    'jest': /\b(jest|@jest)\b/,
    'vitest': /\b(vitest|@vitest)\b/,
    'mocha': /\b(mocha|@mocha)\b/,
    'cypress': /\b(cypress|@cypress)\b/,
    'playwright': /\b(playwright|@playwright)\b/,
    'tailwind': /\b(tailwind|@tailwindcss)\b/,
    'bootstrap': /\b(bootstrap|@bootstrap)\b/,
    'material': /\b(material|@material|@mui)\b/,
    'graphql': /\b(graphql|@apollo|urql|@urql)\b/,
    'prisma': /\b(prisma|@prisma)\b/,
    'drizzle': /\b(drizzle|@drizzle)\b/,
    'mongoose': /\b(mongoose|@mongoose)\b/,
    'sequelize': /\b(sequelize|@sequelize)\b/,
    'typeorm': /\b(typeorm|@typeorm)\b/,
    'redis': /\b(redis|@redis)\b/,
    'elasticsearch': /\b(elasticsearch|elastic|@elastic)\b/,
    'postgres': /\b(postgres|postgresql|@postgres)\b/,
    'mysql': /\b(mysql|@mysql)\b/,
    'mongodb': /\b(mongodb|@mongodb|mongo)\b/,
    'aws': /\b(aws|amazon web services|@aws|@amazonaws)\b/,
    'google': /\b(google|gcp|google cloud|@google)\b/,
    'azure': /\b(azure|microsoft azure|@azure)\b/,
    'docker': /\b(docker|@docker)\b/,
    'kubernetes': /\b(kubernetes|k8s|@kubernetes|@k8s)\b/,
    'terraform': /\b(terraform|@hashicorp)\b/,
    'github': /\b(github|@github)\b/,
    'gitlab': /\b(gitlab|@gitlab)\b/,
    'npm': /\b(npm|@npm)\b/,
    'yarn': /\b(yarn|@yarn)\b/,
    'pnpm': /\b(pnpm|@pnpm)\b/,
    'vite': /\b(vite|@vitejs)\b/,
    'webpack': /\b(webpack|@webpack)\b/,
    'babel': /\b(babel|@babel)\b/,
    'eslint': /\b(eslint|@eslint)\b/,
    'prettier': /\b(prettier|@prettier)\b/,
    'typescript': /\b(typescript|@typescript)\b/,
    'jest': /\b(jest|@jest)\b/,
    'testing': /\b(testing|test|tests|prove)\b/
  };
  
  const foundTags = [];
  for (const [tag, pattern] of Object.entries(tagPatterns)) {
    if (pattern.test(query)) {
      foundTags.push(tag);
    }
  }
  
  if (foundTags.length > 0) {
    filters.tags = foundTags;
  }
  
  // Extract project scope
  if (/\b(cross-project|cross project|multi-project|multi project|progetto|progetti)\b/.test(query)) {
    filters.crossProject = true;
  }
  
  return filters;
}

/**
 * Extract user preferences from the query
 * 
 * @param {string} query - Normalized query string
 * @returns {Object} Object containing user preferences
 */
function extractPreferences(query) {
  const preferences = {};
  
  // Extract limit (e.g., "limit 5", "top 10", "max 3")
  const limitMatch = query.match(/\b(limit|top|max|maximo|migliori|prima|prime)\b\s*\d+/);
  if (limitMatch) {
    const limitNum = parseInt(query.match(/\d+/)[0], 10);
    preferences.limit = limitNum;
  }
  
  // Extract sort preference
  if (/\b(sort|ordina|ordine|sorted|asc|desc|alphabetical|alfabetico)\b/.test(query)) {
    preferences.sort = 'alphabetical';
  }
  
  // Extract relevance preference
  if (/\b(relevant|relevante|top|best|migliore|più rilevante)\b/.test(query)) {
    preferences.sort = 'relevance';
  }
  
  // Extract pagination preference
  if (/\b(page|pagina|pagine|offset|paggina)\b/.test(query)) {
    preferences.pagination = true;
  }
  
  // Extract exact match preference
  if (/^["'].*["']$/.test(query)) {
    preferences.exact = true;
  }
  
  // Extract fuzzy match preference
  if (/\b(fuzzy|approximate|approssimativo|similare|fuzzi)\b/.test(query)) {
    preferences.fuzzy = true;
  }
  
  return preferences;
}

/**
 * Extract search terms from query after removing filter keywords and stopwords.
 * 
 * @param {string} query - Normalized query string
 * @param {Object} filters - Extracted filters
 * @returns {string} Clean search terms
 */
function extractSearchTerms(query, filters) {
  let terms = query;
  
  // Remove filter keywords and their values
  const filterKeywords = [
    'javascript', 'js', 'typescript', 'ts', 'python', 'py', 'go', 'golang',
    'rust', 'rs', 'java', 'cpp', 'c#', 'ruby', 'rb', 'php', 'html',
    'css', 'sql', 'json', 'yaml', 'yml', 'markdown', 'md', 'shell', 'bash',
    'sh', 'docker', 'dockerfile', 'other', 'snippet', 'config', 'configuration',
    'example', 'esempio', 'sample', 'template', 'modello', 'documentation',
    'documentazione', 'code', 'codice', 'script', 'utility', 'utils', 'helper',
    'help', 'library', 'libreria', 'framework', 'tool', 'strumento', 'test',
    'testing', 'build', 'deploy', 'ci', 'cd', 'database', 'db', 'api', 'frontend',
    'backend', 'devops', 'security', 'sicurezza', 'performance', 'prestazioni',
    'cross-project', 'multi-project', 'project', 'progetto', 'tags', 'tag',
    'type', 'tipo', 'language', 'lingua', 'limit', 'top', 'max', 'sort', 'order',
    'relevance', 'relevant', 'page', 'pagina', 'fuzzy', 'approximate', 'similare'
  ];
  
  // Remove known filter keywords
  filterKeywords.forEach(keyword => {
    const regex = new RegExp(`\\b${keyword}\\b`, 'gi');
    terms = terms.replace(regex, '');
  });
  
  // Clean up multiple spaces and trim
  terms = terms.replace(/\s+/g, ' ').trim();
  
  return terms;
}

/**
 * Morphological lexical/identifier intent detection — NO hardcoded vocabulary.
 *
 * A token is identifier-shaped when it matches generic code-identifier morphology
 * (SCREAMING_SNAKE, snake_case, camelCase/PascalCase, dotted names), regardless of
 * the specific words or language. A query is `lexical` when identifier-shaped tokens
 * dominate — exactly the case where dense embedding retrieval is out-of-theme and
 * the BM25 text index should introduce (not only re-score) results.
 *
 * @param {string} query
 * @returns {boolean} true → enable hybrid BM25 union; false → intra-pool re-score only
 */
function isLexicalIntent(query) {
  if (!query || typeof query !== 'string') return false;
  // Preserve case: identifier morphology depends on capitalization, so do NOT lowercase.
  const tokens = query.trim().split(/\s+/).filter((t) => t.length >= 2 && t.length <= 60);
  if (tokens.length === 0) return false;

  const idShape = (t) => {
    // strip surrounding punctuation (quotes, parens) that users wrap around identifiers
    const core = t.replace(/^["'`([\]{}<>]+|["'`)\]{}<>]+$/g, '');
    if (!core) return false;
    return (
      /^[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(core) ||            // SCREAMING_SNAKE
      /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(core) ||                 // snake_case
      /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(core) ||          // camelCase
      /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+$/.test(core) ||        // PascalCase
      /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+$/.test(core)           // dotted
    );
  };

  const idCount = tokens.filter(idShape).length;
  const ratio = idCount / tokens.length;
  // Dominant identifier query, or short identifier query (>=2 id tokens).
  return (idCount >= 2 && ratio >= 0.3) || ratio >= 0.5;
}

/**
 * Keyword extraction for embedding queries.
 *
 * Simple fallback: tokenize, filter noise tokens (length 2–40).
 * This is a minimal safety net — the primary normalization should happen via
 * KNOWLEDGE.md instructions to the LLM before calling auto_retrieve.
 */
function extractKeywords(query) {
  if (!query || typeof query !== 'string') return '';

  const raw = query.trim().toLowerCase();

  // Split on whitespace, punctuation, hyphens, underscores
  const tokens = raw.split(/[\s\-_.,;:!?(){}[\]<>\/\\|@#$%^&*+=~`]+/);

  // Filter noise tokens (length 2–40)
  const meaningful = tokens.filter(token => {
    return token.length >= 2 && token.length <= 40;
  });

  if (meaningful.length === 0) return '';

  // Return all meaningful tokens — no artificial cap. The embedding model handles variable length.
  return meaningful.join(' ');
}

/**
 * Build a Qdrant filter payload from structured intent.
 *
 * Certain filters (language, type, project_id with confident values) become
 * `must` clauses — they must match for a point to be returned.
 * Only low-confidence or absent-filter cases go into `should` as soft boosts.
 *
 * @param {Object} intent - The structured search intent
 * @returns {Object} Qdrant-compatible filter object with must/should clauses
 */
function buildQdrantFilter(intent) {
  const must = [];
  const should = [];

  // ── language (certain) ────────────────────────────────────────────
  if (intent.filters.language) {
    // Map our internal language names to Qdrant stored values
    const langMap = {
      javascript: 'javascript',
      typescript: 'typescript',
      python: 'python',
      go: 'go',
      rust: 'rust',
      java: 'java',
      c: 'c',
      cpp: 'cpp',
      'c#': 'csharp',
      ruby: 'ruby',
      php: 'php',
      html: 'html',
      css: 'css',
      sql: 'sql',
      json: 'json',
      yaml: 'yaml',
      shell: 'shell',
      docker: 'docker',
    };
    const qdrantLang = langMap[intent.filters.language] || intent.filters.language;
    must.push({ key: 'language', match: { value: qdrantLang } });
  }

  // ── type → soft boost (should, not must) ────────────────────────
  // Type hints are suggestions to the DB: matching points get a score bump.
  // They never exclude results — that's what semantic similarity + re-ranking do.
  const KNOWN_PAYLOAD_TYPES = new Set(['code', 'doc']);
  const TYPE_MAP = {
    component: 'code', test: 'code', config: 'code', script: 'code',
    utility: 'code', helper: 'code', library: 'code', framework: 'code',
    tool: 'code', snippet: 'code', example: 'code', template: 'code',
    build: 'code', deploy: 'code', ci: 'code', docker: 'code',
    database: 'code', api: 'code', frontend: 'code', backend: 'code',
    devops: 'code', security: 'code', performance: 'code',
    documentation: 'doc',
  };

  if (intent.filters.type) {
    const mappedType = TYPE_MAP[intent.filters.type];
    if (mappedType && KNOWN_PAYLOAD_TYPES.has(mappedType)) {
      should.push({ key: 'type', match: { value: mappedType } });

    } else if (intent.filters.type) {
      // Unknown search type — no mapping exists. Skip entirely.

    }
  }

  // ── project_id → soft boost (should, not must) ──────────────────
  if (intent.filters.project_id) {
    should.push({ key: 'project_id', match: { value: intent.filters.project_id } });

  }

  // ── tags → soft boost (should) ────────────────────────────────────
  if (intent.filters.tags && intent.filters.tags.length > 0) {
    for (const tag of intent.filters.tags) {
      should.push({ key: 'tags', match: { value: tag } });
    }
  }

  // ── crossProject scope ────────────────────────────────────────────
  if (intent.filters.crossProject) {
    // No filter needed — just means don't exclude other projects.
    // If crossProject is false, we could add a must for project_id match.
  }

  const filter = {};
  if (must.length > 0) filter.must = must;
  if (should.length > 0) filter.should = should;

  // Log what we built for agent observability


  return Object.keys(filter).length > 0 ? filter : null;
}

// Export for use in other modules
module.exports = {
  detectIntent,
  extractKeywords,
  buildQdrantFilter,
  isLexicalIntent
};
