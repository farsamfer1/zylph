/**
 * Data-layer barrel. Main-process code imports from here; nothing in this tree imports
 * `electron`, so the whole layer runs (and is unit-tested) in plain Node.
 */
export * from "./open";
export * from "./migrate";
export * from "./mappers";
export * from "./fts";
export * from "./queries/limits";
export * from "./queries/tracks";
export * from "./queries/albums";
export * from "./queries/artists";
export * from "./queries/search";
export * from "./queries/roots";
export * from "./queries/stats";
export * from "./queries/scan";
export * from "./queries/scanWrite";
