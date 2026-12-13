import { validateFetchProvider, validateSearchProvider } from "../config.js";
import type { ExaDiagnosticSink, FetchProvider, SearchProvider, WebKitConfig } from "../types.js";
import { BraveProvider } from "./brave.js";
import { Context7Provider } from "./context7.js";
import { ExaProvider } from "./exa.js";
import { FirecrawlProvider } from "./firecrawl.js";
import { MarkdownNewProvider } from "./markdown-new.js";
import { TinyFishProvider } from "./tinyfish.js";

export function createSearchProvider(config: WebKitConfig, onDiagnostic?: ExaDiagnosticSink): SearchProvider {
  validateSearchProvider(config.provider_search);
  switch (config.provider_search) {
    case "markdown_new": return new MarkdownNewProvider(config);
    case "exa": return new ExaProvider(config, onDiagnostic);
    case "tinyfish": return new TinyFishProvider(config);
    case "brave": return new BraveProvider(config);
    case "firecrawl": return new FirecrawlProvider(config);
  }
}

export function createFetchProvider(config: WebKitConfig): FetchProvider {
  validateFetchProvider(config.provider_fetch);
  switch (config.provider_fetch) {
    case "context7": return new Context7Provider(config);
    case "exa": return new ExaProvider(config);
    case "tinyfish": return new TinyFishProvider(config);
    case "markdown_new": return new MarkdownNewProvider(config);
    case "firecrawl": return new FirecrawlProvider(config);
  }
}

export function createContext7Provider(config: WebKitConfig): Context7Provider {
  return new Context7Provider(config);
}

export function createCodeSearchProvider(config: WebKitConfig, onDiagnostic?: ExaDiagnosticSink): ExaProvider {
  return new ExaProvider(config, onDiagnostic);
}
