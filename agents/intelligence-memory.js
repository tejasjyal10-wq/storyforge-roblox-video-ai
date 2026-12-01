"use strict";

/**
 * In-memory knowledge store used by StoryForge agents.
 *
 * Supports the current direct-array search API and retains compatibility
 * metadata (`success`, `results`, `memoryId`) for older callers.
 */
class IntelligenceMemory {
  constructor(options = {}) {
    const configuredMaximum = options.maxMemories ?? options.maximumEntries;
    this.maxMemories = Number.isInteger(configuredMaximum) && configuredMaximum > 0
      ? configuredMaximum
      : 5000;
    // Keep the older property available to callers that inspect it.
    this.maximumEntries = this.maxMemories;

    const minimumScore = Number(options.minimumScore);
    this.minimumScore = Number.isFinite(minimumScore)
      ? Math.max(0, Math.min(1, minimumScore))
      : 0.05;

    this.entries = new Map();
    this.lastAnalysis = null;
  }

  store(knowledge = {}) {
    if (!knowledge || typeof knowledge !== "object" || Array.isArray(knowledge)) {
      return { success: false, error: "Knowledge must be an object." };
    }

    if (typeof knowledge.content !== "string" || !knowledge.content.trim()) {
      return { success: false, error: "Knowledge content is required." };
    }

    const content = knowledge.content.trim();
    const category = this.normalizeText(knowledge.category || "general");
    const normalizedContent = this.normalizeText(content);

    const existing = Array.from(this.entries.values()).find((entry) =>
      this.normalizeText(entry.content) === normalizedContent && entry.category === category
    );

    if (existing) {
      const memory = this.cloneMemory(existing);
      return {
        success: false,
        duplicate: true,
        memory,
        memoryId: existing.id,
        totalEntries: this.entries.size,
        error: "Duplicate memory."
      };
    }

    if (this.entries.size >= this.maxMemories) {
      return {
        success: false,
        duplicate: false,
        error: "Memory capacity reached.",
        totalEntries: this.entries.size
      };
    }

    const id = typeof knowledge.id === "string" && knowledge.id.trim()
      ? knowledge.id.trim()
      : this.createId();

    if (this.entries.has(id)) {
      return { success: false, error: "Memory ID already exists." };
    }

    const now = new Date().toISOString();
    const memory = {
      id,
      content,
      category,
      tags: this.normalizeTags(knowledge.tags),
      metadata: this.cloneObject(knowledge.metadata),
      createdAt: typeof knowledge.createdAt === "string" ? knowledge.createdAt : now,
      updatedAt: typeof knowledge.updatedAt === "string" ? knowledge.updatedAt : now,
      accessCount: Number.isInteger(knowledge.accessCount) && knowledge.accessCount >= 0
        ? knowledge.accessCount
        : 0
    };

    this.entries.set(id, memory);
    const storedMemory = this.cloneMemory(memory);

    return {
      success: true,
      duplicate: false,
      memory: storedMemory,
      memoryId: id,
      totalEntries: this.entries.size
    };
  }

  /**
   * Returns an array of memories for the current API. The array also exposes
   * legacy object-style properties so older callers using result.results keep
   * working while the repository transitions to the array contract.
   */
  search(query, options = {}) {
    if (typeof query !== "string" || !query.trim()) {
      const empty = [];
      empty.success = false;
      empty.query = typeof query === "string" ? query : "";
      empty.totalMatches = 0;
      empty.results = [];
      empty.error = "A valid search query is required.";
      this.lastAnalysis = {
        query: empty.query,
        totalMatches: 0,
        returned: 0,
        searchedAt: new Date().toISOString(),
        error: empty.error
      };
      return empty;
    }

    const limitValue = Number(options.limit ?? 10);
    const limit = Number.isFinite(limitValue) ? Math.max(1, Math.floor(limitValue)) : 10;
    const category = options.category ? this.normalizeText(options.category) : null;
    const queryTokens = this.tokenize(query);
    const ranked = [];

    for (const stored of this.entries.values()) {
      if (category && stored.category !== category) continue;
      const score = this.calculateScore(query, queryTokens, stored);
      if (score < this.minimumScore) continue;
      ranked.push({ memory: stored, score });
    }

    ranked.sort((a, b) => b.score - a.score || a.memory.createdAt.localeCompare(b.memory.createdAt));
    const selected = ranked.slice(0, limit);

    const memories = selected.map(({ memory, score }) => {
      memory.accessCount += 1;
      return { ...this.cloneMemory(memory), score };
    });

    const legacyResults = memories.map((memory) => ({
      memory: this.cloneMemory(memory),
      score: memory.score
    }));

    memories.success = true;
    memories.query = query;
    memories.totalMatches = ranked.length;
    memories.results = legacyResults;
    memories.analysis = {
      query,
      totalMatches: ranked.length,
      returned: memories.length,
      searchedAt: new Date().toISOString(),
      category: category || null
    };

    this.lastAnalysis = { ...memories.analysis };
    return memories;
  }

  calculateScore(query, queryTokens, memory) {
    const normalizedQuery = this.normalizeText(query);
    const normalizedContent = this.normalizeText(memory.content);
    const contentTokens = new Set(this.tokenize(memory.content));
    const tagTokens = new Set(this.tokenize(memory.tags.join(" ")));
    const categoryTokens = new Set(this.tokenize(memory.category));

    let score = normalizedContent.includes(normalizedQuery) ? 0.5 : 0;
    let contentMatches = 0;
    let tagMatches = 0;
    let categoryMatches = 0;

    for (const token of queryTokens) {
      if (contentTokens.has(token)) contentMatches++;
      if (tagTokens.has(token)) tagMatches++;
      if (categoryTokens.has(token)) categoryMatches++;
    }

    if (queryTokens.length) {
      score += (contentMatches / queryTokens.length) * 0.35;
      score += (tagMatches / queryTokens.length) * 0.25;
      score += (categoryMatches / queryTokens.length) * 0.1;
    }

    // Access frequency is a small tie-breaker, not a substitute for relevance.
    score += Math.min(memory.accessCount * 0.01, 0.05);
    return Math.min(score, 1);
  }

  get(memoryId) {
    const memory = this.entries.get(memoryId);
    if (!memory) return null;
    memory.accessCount += 1;
    return this.cloneMemory(memory);
  }

  getAll(options = {}) {
    const category = options.category ? this.normalizeText(options.category) : null;
    return Array.from(this.entries.values())
      .filter((memory) => !category || memory.category === category)
      .map((memory) => this.cloneMemory(memory));
  }

  update(memoryId, changes = {}) {
    const memory = this.entries.get(memoryId);
    if (!memory) return { success: false, error: "Memory not found." };
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) {
      return { success: false, error: "Memory changes must be an object." };
    }

    const nextContent = changes.content === undefined ? memory.content : changes.content;
    if (typeof nextContent !== "string" || !nextContent.trim()) {
      return { success: false, error: "Updated content must be a non-empty string." };
    }

    const nextCategory = changes.category === undefined
      ? memory.category
      : this.normalizeText(changes.category || "general");
    const duplicate = Array.from(this.entries.values()).find((entry) =>
      entry.id !== memoryId &&
      entry.category === nextCategory &&
      this.normalizeText(entry.content) === this.normalizeText(nextContent)
    );
    if (duplicate) {
      return { success: false, duplicate: true, error: "Update would create a duplicate memory." };
    }

    if (changes.tags !== undefined) memory.tags = this.normalizeTags(changes.tags);
    if (changes.metadata !== undefined) {
      if (!changes.metadata || typeof changes.metadata !== "object" || Array.isArray(changes.metadata)) {
        return { success: false, error: "Metadata must be an object." };
      }
      memory.metadata = this.cloneObject(changes.metadata);
    }

    memory.content = nextContent.trim();
    memory.category = nextCategory;
    memory.updatedAt = new Date().toISOString();

    return {
      success: true,
      memoryId,
      memory: this.cloneMemory(memory)
    };
  }

  remove(memoryId) {
    if (!this.entries.has(memoryId)) {
      return { success: false, error: "Memory not found." };
    }
    this.entries.delete(memoryId);
    return { success: true, memoryId, totalEntries: this.entries.size };
  }

  getStats() {
    const categories = {};
    let totalAccesses = 0;
    for (const memory of this.entries.values()) {
      categories[memory.category] = (categories[memory.category] || 0) + 1;
      totalAccesses += memory.accessCount;
    }
    return {
      total: this.entries.size,
      categories,
      categoryCount: Object.keys(categories).length,
      maxMemories: this.maxMemories,
      remainingCapacity: Math.max(0, this.maxMemories - this.entries.size),
      totalAccesses
    };
  }

  getLastAnalysis() {
    return this.lastAnalysis ? { ...this.lastAnalysis } : null;
  }

  clear() {
    const removed = this.entries.size;
    this.entries.clear();
    this.lastAnalysis = null;
    return { success: true, removed, totalEntries: 0 };
  }

  export() {
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      entries: this.getAll()
    };
  }

  import(data, options = {}) {
    if (!data || typeof data !== "object" || !Array.isArray(data.entries)) {
      return { success: false, error: "Invalid memory import format." };
    }

    const replace = options.replace === true;
    if (replace) this.clear();

    let imported = 0;
    let skipped = 0;
    let errors = 0;

    for (const entry of data.entries) {
      const result = this.store(entry);
      if (result.success) imported++;
      else if (result.duplicate) skipped++;
      else errors++;
    }

    return {
      success: errors === 0,
      imported,
      skipped,
      errors,
      totalEntries: this.entries.size
    };
  }

  normalizeTags(tags) {
    if (!Array.isArray(tags)) return [];
    return [...new Set(tags
      .filter((tag) => typeof tag === "string")
      .map((tag) => this.normalizeText(tag))
      .filter(Boolean))];
  }

  normalizeText(value) {
    return String(value ?? "").toLowerCase().trim().replace(/\s+/g, " ");
  }

  tokenize(value) {
    return this.normalizeText(value).split(/[^a-z0-9]+/).filter((token) => token.length > 1);
  }

  cloneObject(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return { ...value };
  }

  cloneMemory(memory) {
    return {
      ...memory,
      tags: [...memory.tags],
      metadata: this.cloneObject(memory.metadata)
    };
  }

  createId() {
    return `memory_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

module.exports = IntelligenceMemory;
