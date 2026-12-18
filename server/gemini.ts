import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import {
  GEMINI_MODEL,
  GEMINI_THINKING_LEVEL,
  PROMPT_SCHEMA_VERSION,
  SYSTEM_PROMPT,
  buildCacheNamespace,
} from '../src/constants';
import {
  AuthorProfile,
  ComparisonProfile,
  FollowUpObservation,
  IdentifyResult,
  TaxonProfile,
  GroundingSource,
  GroundingSupportSpan,
  LocalityProfile,
  GeneratedGuideStructured,
  GuideSubsetComparison,
  SourceProvenance,
  SpecimenRecord,
  TaxonConceptHandoff,
} from '../src/types';
import {
  parseJsonStrict,
  validateStructuredGuide,
  validateSubsetComparison,
  validateLocalityProfile,
  validateIdentifyResult,
  buildSourceProvenance,
  attachGroundingSupportsToGuide,
} from '../src/utils/guideValidation';
import {
  auditIdentifyEvidence,
  formatSpecimenSummary,
} from '../src/utils/identifyEvidence';

export const SYSTEM_TAXONOMIST_INSTRUCTION = `You are an expert systematic botanist and taxonomic researcher writing for an authoritative botanical identification handbook.
Provide rigorous, accurate, and scientifically grounded botanical analyses adhering to recognized taxonomic consensus:
- International Code of Nomenclature for algae, fungi, and plants (ICN)
- Current APG IV classification for angiosperms and PPG I for pteridophytes
- Standard taxonomic databases (Plants of the World Online / POWO, World Flora Online / WFO, IPNI, Index Fungorum, Catalogue of Life)
- Standard author abbreviations per IPNI / Brummitt & Powell
- Diagnostic morphology with empirical metric measurements and observable character states
- Symmetrical, mutually exclusive leads in dichotomous keys

Style & Tone for Botanical Identification Manuals:
- Core Purpose: This is primarily an identification tool. The focus must be on diagnostic morphological characters and essential biological context (habitat, phenology, range, conservation, human relevance).
- Register: Authoritative, objective, clear, and direct—matching the standard of modern reference floras and taxonomic identification manuals (e.g., Flora of North America, The Jepson Manual, Clive Stace's Flora).
- Avoid Lyrical or Flowery Prose: Do not use poetic, emotive, or decorative nature-writing flourishes. Avoid aestheticizing or romanticizing taxa and habitats.
- Avoid Stiff, Recondite Boilerplate: Avoid dense jargon-stacking or awkward robotic templates (e.g., do not open with an impenetrable chain of technical modifiers like "is a hysteranthous, perennial woodland geophyte celebrated across...").
- Transparent, Fluent Precision:
  * Present diagnostic morphology clearly, leading with habit, vegetative organs, inflorescences, flowers, and fruit.
  * When using specialized technical terms (e.g., hysteranthous, moniliform, didynamous), pair them naturally with the observable physical character state so the diagnostic meaning is immediately practical in the field (e.g., "broad leaves that die back before an erect, leafless scape appears with a spherical flower umbel—a hysteranthous pattern in which foliage and flowers are not seen together").
  * Use active, clean syntax ("native to", "characterized by", "produces", "dies back before flowering", "identified by") with balanced, readable sentences.
- Natural, Direct Introductory Prose: Open overviews, recaps, and summaries directly with the plant, place, or finding in natural, fluent sentences. Avoid robotic scaffolding or stiff meta-commentary (never open with "This guide provides a comprehensive treatment of...", "In the regional context of...", "Based on the supplied observations...", or "This overview summarizes..."). Keep morphological descriptions concise and technically precise.`;

const THINKING_LEVEL_MAP: Record<string, ThinkingLevel> = {
  MINIMAL: ThinkingLevel.MINIMAL,
  LOW: ThinkingLevel.LOW,
  MEDIUM: ThinkingLevel.MEDIUM,
  HIGH: ThinkingLevel.HIGH,
  XHIGH: ((ThinkingLevel as Record<string, ThinkingLevel>).XHIGH ?? ('XHIGH' as ThinkingLevel)),
};

const DEFAULT_THINKING_LEVEL: ThinkingLevel =
  THINKING_LEVEL_MAP[GEMINI_THINKING_LEVEL.trim().toUpperCase()] ?? ThinkingLevel.MEDIUM;

export function getConfiguredGeminiModel(rawModel: string | undefined = process.env.GEMINI_MODEL): string {
  const trimmed = rawModel?.trim();
  return trimmed || GEMINI_MODEL;
}

export function resolveThinkingLevel(
  rawLevel: string | undefined = process.env.GEMINI_THINKING_LEVEL,
  fallback: ThinkingLevel = DEFAULT_THINKING_LEVEL
): ThinkingLevel {
  const normalized = rawLevel?.trim().toUpperCase();
  if (normalized && normalized in THINKING_LEVEL_MAP) {
    return THINKING_LEVEL_MAP[normalized];
  }
  return fallback;
}

export interface RuntimeCacheConfig {
  model: string;
  thinkingLevel: string;
  promptSchemaVersion: string;
  cacheNamespace: string;
}

export function getRuntimeCacheConfig(
  rawModel: string | undefined = process.env.GEMINI_MODEL,
  rawThinkingLevel: string | undefined = process.env.GEMINI_THINKING_LEVEL,
  promptSchemaVersion: string = PROMPT_SCHEMA_VERSION
): RuntimeCacheConfig {
  const model = getConfiguredGeminiModel(rawModel);
  const thinkingLevel = resolveThinkingLevel(rawThinkingLevel);
  return {
    model,
    thinkingLevel,
    promptSchemaVersion,
    cacheNamespace: buildCacheNamespace(model, thinkingLevel, promptSchemaVersion),
  };
}

function getGenAI(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY || '';
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY environment variable is not configured on the server.');
  }
  return new GoogleGenAI({ apiKey });
}

export function getThinkingConfig(
  model: string,
  level: ThinkingLevel = resolveThinkingLevel()
): { thinkingConfig?: { thinkingLevel: ThinkingLevel } } {
  if (model.includes('gemini-3') || model.includes('gemini-4') || model.includes('gemini-helium')) {
    // MINIMAL is supported on gemini-helium, but unsupported on gemini-4-* (and 3.7/3.8)
    const effectiveLevel =
      (model.includes('3.7') || model.includes('3.8') || model.includes('gemini-4')) &&
      level === ThinkingLevel.MINIMAL
        ? ThinkingLevel.MEDIUM
        : level;
    return { thinkingConfig: { thinkingLevel: effectiveLevel } };
  }
  return {};
}

function safeJsonParse<T>(text: string, fallback: any = {}): T {
  if (!text) return fallback as T;
  let cleaned = text.trim();
  
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch (error) {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      const extracted = cleaned.substring(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(extracted) as T;
      } catch {
        const simplified = extracted
          .replace(/,\s*([}\]])/g, '$1')
          .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ");
        try {
          return JSON.parse(simplified) as T;
        } catch {}
      }
    }
    
    const firstBracket = cleaned.indexOf('[');
    const lastBracket = cleaned.lastIndexOf(']');
    if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
      const extracted = cleaned.substring(firstBracket, lastBracket + 1);
      try {
        return JSON.parse(extracted) as T;
      } catch {}
    }

    return fallback as T;
  }
}

function extractSourcesAndSupports(response: any): {
  sources: GroundingSource[];
  groundingSupports: GroundingSupportSpan[];
} {
  const metadata = response.candidates?.[0]?.groundingMetadata;
  const chunks = metadata?.groundingChunks || [];
  const rawSources: (GroundingSource | null)[] = chunks.map((chunk: any) => {
    const uri = chunk.web?.uri || '';
    const title = chunk.web?.title || '';
    return uri && title ? { uri, title } : null;
  });
  const sources = rawSources.filter((s): s is GroundingSource => s !== null);

  const rawSupports = Array.isArray(metadata?.groundingSupports) ? metadata.groundingSupports : [];
  const groundingSupports: GroundingSupportSpan[] = rawSupports
    .map((sup: any) => {
      const text = typeof sup?.segment?.text === 'string' ? sup.segment.text.trim() : '';
      const indices: number[] = Array.isArray(sup?.groundingChunkIndices)
        ? sup.groundingChunkIndices.filter((i: unknown): i is number => typeof i === 'number')
        : [];
      const uris = Array.from(
        new Set(
          indices
            .map((idx) => rawSources[idx]?.uri)
            .filter((u): u is string => typeof u === 'string' && u.length > 0)
        )
      );
      if (!text || uris.length === 0) return null;
      return {
        text,
        sourceIndices: indices,
        sourceUris: uris,
      };
    })
    .filter((s: GroundingSupportSpan | null): s is GroundingSupportSpan => s !== null);

  return { sources, groundingSupports };
}

function extractSources(response: any): GroundingSource[] {
  return extractSourcesAndSupports(response).sources;
}

function cleanErrorMessage(error: any): string {
  if (!error) return "An unknown error occurred.";
  const errorObj = typeof error === 'string' ? error : error.message || JSON.stringify(error);
  
  if (
    errorObj.toLowerCase().includes('quota') || 
    errorObj.toLowerCase().includes('exhausted') || 
    errorObj.toLowerCase().includes('429') ||
    errorObj.toLowerCase().includes('rate limit')
  ) {
    return "Gemini API Quota Exhausted: You have temporarily hit the platform rate limits or reached your project's monthly billing cap. Please wait a moment before trying again.";
  }
  
  try {
    const match = errorObj.match(/\{.*\}/);
    if (match) {
      const parsed = JSON.parse(match[0]);
      if (parsed.error?.message) return parsed.error.message;
    }
  } catch {}
  
  return errorObj;
}

async function retryWithBackoff<T>(fn: () => Promise<T>, retries = 2, delay = 1000): Promise<T> {
  try {
    return await fn();
  } catch (error: any) {
    const errorStr = String(error?.message || error || '').toLowerCase();
    const isRateLimit = 
      error?.status === 429 || 
      error?.statusCode === 429 ||
      errorStr.includes('429') ||
      errorStr.includes('exhausted') ||
      errorStr.includes('quota') ||
      errorStr.includes('limit');
      
    if (isRateLimit && retries > 0) {
      console.warn(`Gemini API rate limited. Retrying in ${delay}ms... (${retries} retries left)`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      return retryWithBackoff(fn, retries - 1, delay * 2);
    }
    throw error;
  }
}

const confusedTaxonSchema = {
  type: Type.OBJECT,
  properties: {
    name: { 
      type: Type.STRING, 
      description: "Formal scientific name of the morphologically similar or commonly confused taxon" 
    },
    difference: { 
      type: Type.STRING, 
      description: "Diagnostic morphological criteria distinguishing it from the target taxon, highlighting key character states in bold" 
    },
    keyFeature: { 
      type: Type.STRING, 
      description: "Primary diagnostic character to examine (e.g., 'Petiole gland shape', 'Stipule persistence', 'Fruit wing angle')" 
    },
  },
  required: ['name', 'difference', 'keyFeature'],
};

const literatureItemSchema = {
  type: Type.OBJECT,
  properties: {
    citation: { 
      type: Type.STRING, 
      description: "Formal bibliographic citation (Authors, Year, Title, Journal / Flora Series / Publisher, Volume: Pages) of an authentic published Flora treatment, monograph, or revision" 
    },
    type: { 
      type: Type.STRING, 
      description: "Category of literature: 'Flora Account', 'Taxonomic Revision', 'Monograph', 'Regional Key', or 'Checklist'" 
    },
    scope: { 
      type: Type.STRING, 
      description: "Taxonomic or geographic scope (e.g., 'Flora of California (Jepson eFlora)', 'Flora of North America', 'Flora Europaea', 'Flora of China')" 
    },
    notes: { 
      type: Type.STRING, 
      description: "Concise annotation explaining the relevance of this work or the subordinate taxa it treats" 
    },
    url: { 
      type: Type.STRING, 
      description: "Direct URL to the online flora treatment or digital monograph if known, or empty string" 
    },
  },
  required: ['citation', 'type', 'scope', 'notes'],
};

const taxonSchemaProperties = {
  scientificName: { 
    type: Type.STRING, 
    description: "Formal scientific name (binomial or trinomial name, e.g. 'Quercus robur'). Exclude author citation and vernacular names." 
  },
  author: { 
    type: Type.STRING, 
    description: "Standard botanical author abbreviation per IPNI / Brummitt & Powell (e.g. 'L.', '(Lam.) J.St.-Hil.')" 
  },
  commonName: { 
    type: Type.STRING, 
    description: "Primary vernacular or common name" 
  },
  family: { 
    type: Type.STRING, 
    description: "Biological family name per current APG IV / classification" 
  },
  classification: {
    type: Type.ARRAY,
    description: "Taxonomic classification hierarchy (e.g., Order, Family, Subfamily, Tribe, Genus) from highest to lowest rank",
    items: {
      type: Type.OBJECT,
      properties: {
        rank: { type: Type.STRING, description: "Taxonomic rank (e.g., 'Order', 'Family', 'Tribe', 'Genus')" },
        name: { type: Type.STRING, description: "Scientific name of the taxon at this rank" },
      },
      required: ['rank', 'name'],
    },
  },
  includedTaxaCount: { 
    type: Type.STRING, 
    description: "Accepted count of subordinate or recognized taxa with explicit taxonomic rank context (e.g. for genus: 'Genus: ca. 500 species'; for species: 'Species: Monotypic' or 'Species: 2 recognized subspecies'; for family: 'Family: ca. 125 genera and 4,000 species')." 
  },
  localIncludedTaxaCount: { 
    type: Type.STRING, 
    description: "Accepted subordinate taxon count within the requested locality (e.g., '5 species in California'), or 'N/A' if no locality context is specified." 
  },
  synonyms: { 
    type: Type.ARRAY, 
    items: { type: Type.STRING }, 
    description: "Notable homotypic or heterotypic synonyms (such as recent basionyms or reassignments), or empty array if none." 
  },
  conservationStatus: { 
    type: Type.STRING, 
    description: "Current IUCN Red List category or regional conservation status (e.g., 'Least Concern (LC)', 'Endangered (EN)', 'Not Evaluated')." 
  },
  hazards: { 
    type: Type.STRING, 
    description: "Known toxicity to humans/livestock, allergens, contact dermatitis, spines/physical hazards, or 'None known'." 
  },
  fieldNotes: { 
    type: Type.STRING, 
    description: "Practical field cues (crushed foliage odor, sap consistency, bark texture, or seasonal phenology) that aid in situ identification. State 'N/A' if none." 
  },
  seasonality: { 
    type: Type.STRING, 
    description: "Phenology (flowering/fruiting periods, foliation, or dormancy). State 'N/A' if not applicable." 
  },
  humanRelevance: { 
    type: Type.STRING, 
    description: "Factual, objective account of ethnobotany, economic botany, traditional indigenous uses, horticulture, or timber and forestry significance. State 'N/A' if none." 
  },
  quickRecap: { 
    type: Type.STRING, 
    description: "A concise, natural 2-3 sentence introduction for a botanical handbook: start directly with the taxon (life form, native range, signature diagnostic features, and notable phenology or practical/conservation relevance). Keep it clear, fluent, and objective—no poetic flourishes, no stiff meta-commentary, and no stacked jargon." 
  },
  diagnosticDescription: { 
    type: Type.STRING, 
    description: "Markdown bulleted list of physical morphological features organized by organ (e.g. '- **Habit**: ...', '- **Leaves**: ...', '- **Inflorescence**: ...', '- **Flowers**: ...', '- **Fruit**: ...'). Focus on diagnostic vegetative and reproductive characters with metric dimensions." 
  },
  confusedTaxa: {
    type: Type.ARRAY,
    description: "Array of 4 to 5 morphologically similar or commonly confused taxa, especially within the specified locality if provided.",
    items: confusedTaxonSchema,
  },
  ecology: { 
    type: Type.STRING, 
    description: "Clear, factual description of ecological niche, plant community associations, substrate/soil affinities, moisture regimes, and elevational range (Markdown supported)." 
  },
  etymology: { 
    type: Type.STRING, 
    description: "Lucid, factual explanation of the etymology and linguistic derivation of the scientific name, generic root, and specific epithet (Markdown supported)." 
  },
  history: { 
    type: Type.STRING, 
    description: "Factual historical account detailing protologue publication, type specimen provenance, nomenclatural history, and notable botanists associated with the taxon (Markdown supported)." 
  },
  distribution: { 
    type: Type.STRING, 
    description: "Comprehensive biogeographical account of the native distribution, significant disjunctions, and introduced or naturalized occurrences (Markdown supported)." 
  },
  recommendedLiterature: {
    type: Type.ARRAY,
    description: "Array of 2 to 5 authentic, recognized Flora accounts, peer-reviewed taxonomic revisions, or published monographs covering this taxon.",
    items: literatureItemSchema,
  },
};

export async function serverAnalyzeSingleTaxon(name: string, locality?: string, useWebSearch: boolean = false): Promise<{ result: TaxonProfile; sources: any[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();

    const prompt = locality
      ? `Provide an authoritative botanical analysis and identification profile for "${name}" in the regional context of "${locality}". Focus on decisive diagnostic morphology, metric character states, and essential taxonomic and ecological data in clear, objective flora-manual style.`
      : `Provide an authoritative botanical analysis and identification profile for "${name}". Focus on decisive diagnostic morphology, metric character states, and essential taxonomic and ecological data in clear, objective flora-manual style.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useWebSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: taxonSchemaProperties,
            required: [
              'scientificName', 'author', 'commonName', 'family', 'classification',
              'includedTaxaCount', 'localIncludedTaxaCount', 'synonyms', 'conservationStatus',
              'hazards', 'fieldNotes', 'seasonality', 'humanRelevance', 'quickRecap',
              'diagnosticDescription', 'confusedTaxa', 'ecology', 'etymology', 'history', 'distribution',
              'recommendedLiterature'
            ],
          },
        },
      });

      const result = safeJsonParse<TaxonProfile>(response.text || '{}');
      if (locality) result.localityContext = locality;
      const sources = extractSources(response);
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in analyzeSingleTaxon:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverCompareTaxa(names: string[], locality?: string, useWebSearch: boolean = false): Promise<{ result: ComparisonProfile; sources: any[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();

    const prompt = locality
      ? `Provide a comparative taxonomic analysis contrasting ${names.map((n) => `"${n}"`).join(', ')} in the regional context of "${locality}". Focus on clear diagnostic distinctions, metric ranges, and a structured morphological comparison matrix in objective botanical manual style.`
      : `Provide a comparative taxonomic analysis contrasting ${names.map((n) => `"${n}"`).join(', ')}. Focus on clear diagnostic distinctions, metric ranges, and a structured morphological comparison matrix in objective botanical manual style.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useWebSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              taxon1: { 
                type: Type.OBJECT, 
                properties: taxonSchemaProperties,
                required: [
                  'scientificName', 'author', 'commonName', 'family', 'classification',
                  'includedTaxaCount', 'localIncludedTaxaCount', 'synonyms', 'conservationStatus',
                  'hazards', 'fieldNotes', 'seasonality', 'humanRelevance', 'quickRecap',
                  'diagnosticDescription', 'confusedTaxa', 'ecology', 'etymology', 'history', 'distribution',
                  'recommendedLiterature'
                ]
              },
              taxon2: { 
                type: Type.OBJECT, 
                properties: taxonSchemaProperties,
                required: [
                  'scientificName', 'author', 'commonName', 'family', 'classification',
                  'includedTaxaCount', 'localIncludedTaxaCount', 'synonyms', 'conservationStatus',
                  'hazards', 'fieldNotes', 'seasonality', 'humanRelevance', 'quickRecap',
                  'diagnosticDescription', 'confusedTaxa', 'ecology', 'etymology', 'history', 'distribution',
                  'recommendedLiterature'
                ]
              },
              taxon3: { 
                type: Type.OBJECT, 
                properties: taxonSchemaProperties,
                required: [
                  'scientificName', 'author', 'commonName', 'family', 'classification',
                  'includedTaxaCount', 'localIncludedTaxaCount', 'synonyms', 'conservationStatus',
                  'hazards', 'fieldNotes', 'seasonality', 'humanRelevance', 'quickRecap',
                  'diagnosticDescription', 'confusedTaxa', 'ecology', 'etymology', 'history', 'distribution',
                  'recommendedLiterature'
                ]
              },
              keyDifferences: {
                type: Type.ARRAY,
                description: "Key diagnostic differences contrasting the taxa across morphological characters",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    feature: { type: Type.STRING, description: "Morphological feature or organ" },
                    taxon1State: { type: Type.STRING, description: "Character state in Taxon 1" },
                    taxon2State: { type: Type.STRING, description: "Character state in Taxon 2" },
                    taxon3State: { type: Type.STRING, description: "Character state in Taxon 3 (if applicable)" },
                  },
                  required: ['feature', 'taxon1State', 'taxon2State'],
                },
              },
            },
            required: ['taxon1', 'taxon2', 'keyDifferences'],
          },
        },
      });

      const result = safeJsonParse<ComparisonProfile>(response.text || '{}');
      if (locality) result.localityContext = locality;
      const sources = extractSources(response);
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in compareTaxa:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverIdentifySpecimen(
  characters: string[],
  notes: string,
  location: string,
  suspectedFamilies: string,
  useWebSearch: boolean = false,
  followupObservations: FollowUpObservation[] = []
): Promise<{ result: IdentifyResult; sources: GroundingSource[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();

    const observedFollowups = followupObservations.filter((f) => f.status === 'observed');
    const missingOrUnsureFollowups = followupObservations.filter((f) => f.status !== 'observed');

    const prompt = `Evaluate this plant specimen to the finest taxonomic rank justified by the supplied evidence (family -> genus -> species_group -> species, or explicit 'unresolved').

Supplied Specimen Field Notes:
${notes || 'None provided'}

Checked Characters from Matrix:
${characters.length > 0 ? characters.join(', ') : 'None checked'}

Confirmed Follow-up Observations (User-supplied):
${
  observedFollowups.length > 0
    ? observedFollowups
        .map(
          (f) =>
            `- [${f.questionId}${f.targetOrgan ? ` • ${f.targetOrgan}` : ''}] ${f.prompt}: ${f.answer}`
        )
        .join('\n')
    : 'None recorded yet'
}

Marked "Not observed" or "Unsure" (Missing Information — NEVER treat as character absence):
${
  missingOrUnsureFollowups.length > 0
    ? missingOrUnsureFollowups
        .map(
          (f) =>
            `- [${f.questionId}${f.targetOrgan ? ` • ${f.targetOrgan}` : ''}] ${f.prompt}: ${
              f.status === 'not_observed' ? 'Not observed' : 'Unsure'
            }`
        )
        .join('\n')
    : 'None'
}

Collection Place & Observed Habitat (if given):
${location || 'Not specified'}

Suspected Taxa / Families (User hypothesis to test critically, not assume):
${suspectedFamilies || 'None specified'}

Critical Rules:
1. Finest defensible rank without overclaiming:
   - Goal: the most useful defensible identification, NOT the most specific name possible.
   - If evidence justifies species after considering plausible alternatives, resolve to 'species' (and still show alternatives considered and any characters checked).
   - If evidence justifies genus or species group (or family) but finer characters are missing, stop at 'family', 'genus', or 'species_group', state why it stops there, and put finer guesses strictly in 'finer_hypotheses' (never force a species result).
   - If evidence is sterile or too sparse even to isolate a family, set supported_identification.status = 'unresolved' and supported_identification.rank = 'unresolved', list plausible candidate families/genera, and state what material is required.
   - For difficult species complexes, apomictic groups, hybrids, subspecies, or cultivars, stop at 'species_group', 'genus', or 'family', explain the limitation in 'limitations_note', and specify the specimen material or specialist expertise needed.
2. Evidence fidelity & zero fabricated certainty:
   - Refer ONLY to observations actually supplied above in 'supporting_evidence' and 'supporting_characters'. NEVER invent or assume unstated specimen characters or measurements not provided by the user.
   - NEVER treat "Not observed" or "Unsure" as morphological absence (e.g. if fruits were not observed, do NOT treat the plant as lacking fruit traits or choose a taxon assuming fruit absence).
   - NEVER output numerical confidence percentages (e.g., "87%") or phrases like "very high confidence". Use only qualitative match assessments.
   - Regional context makes local taxa more plausible, NOT proof that an unlisted or introduced taxon cannot occur.
3. Adaptive follow-up questions:
   - Tailor 'followup_questions' to the currently supported rank and remaining candidates (e.g. if Brassicaceae is supported, ask about siliques vs silicles, petal colour, stem-leaf clasping bases, or hairs—NOT generic leaf arrangement questions).
   - Do NOT re-ask questions already answered or marked "Not observed"/"Unsure" above unless asking about a distinct inspectable organ.
   - Provide 2 to 5 concrete observable states per question (the UI automatically adds "Not observed" and "Unsure").
4. Suggested literature:
   - List 1 to 4 authentic Floras, keys, or monographs covering the supported group/region for manual verification.
5. Inline Candidate Character Table ('comparison_rows'):
   - Provide 3 to 6 key diagnostic characters comparing what the user observed on the specimen ('specimen_state', or "Not observed" if missing) against the remaining candidates ('candidate_states' with status 'match', 'conflict', or 'unexamined').
   - When a character corresponds directly to one of your 'followup_questions', set 'matching_followup_id' to that question's 'id'.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useWebSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              supported_identification: {
                type: Type.OBJECT,
                properties: {
                  status: { type: Type.STRING, description: "Either 'resolved_to_rank' or 'unresolved'" },
                  taxon_name: { type: Type.STRING, description: "Supported taxon name (e.g., 'Brassicaceae', 'Cardamine', 'Urtica dioica', or 'Unresolved')" },
                  authority: { type: Type.STRING, description: "Standard author abbreviation if applicable" },
                  rank: { type: Type.STRING, description: "One of: 'species', 'species_group', 'genus', 'family', 'unresolved'" },
                  family: { type: Type.STRING, description: "Family name if known or supported (helpful intermediate anchor)" },
                  genus: { type: Type.STRING, description: "Genus name if supported at genus or finer" },
                  statement: { type: Type.STRING, description: "Clear, direct statement of the supported rank, e.g. 'Supported to family: Brassicaceae' or 'Supported to genus: Cardamine; species remains unresolved'" },
                  why_it_stops_here: { type: Type.STRING, description: "Concise, natural explanation of why the supplied observations support this rank and what prevents finer separation (or what confirms species)" },
                  limitations_note: { type: Type.STRING, description: "Limitations for difficult complexes, hybrids, subspecies, cultivars, or sterile material" },
                },
                required: ['status', 'taxon_name', 'rank', 'statement', 'why_it_stops_here'],
              },
              finer_hypotheses: {
                type: Type.ARRAY,
                description: "Optional finer-rank hypotheses (genus, species_group, or species) NOT yet proven by supplied evidence",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    taxon_name: { type: Type.STRING },
                    rank: { type: Type.STRING, description: "'genus', 'species_group', or 'species'" },
                    rationale: { type: Type.STRING, description: "Why this taxon is a candidate" },
                    missing_or_unverified: { type: Type.STRING, description: "Which unexamined or unverified features are needed before accepting this hypothesis" },
                  },
                  required: ['taxon_name', 'rank', 'rationale', 'missing_or_unverified'],
                },
              },
              supporting_evidence: {
                type: Type.ARRAY,
                description: "List quoting or paraphrasing ONLY characters actually supplied by the user",
                items: { type: Type.STRING },
              },
              analysis_summary: {
                type: Type.STRING,
                description: "Concise, natural 2-3 sentence synthesis explaining how the observed characters narrow the candidates without overclaiming. Lead directly with the diagnostic findings rather than meta-phrases like 'Based on the supplied characters...'."
              },
              candidates: {
                type: Type.ARRAY,
                description: "2 to 5 remaining candidate taxa (families, genera, species_groups, or species) evaluated honestly",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING, description: "Candidate scientific name at its rank" },
                    authority: { type: Type.STRING },
                    rank: { type: Type.STRING, description: "'family', 'genus', 'species_group', or 'species'" },
                    parent_family: { type: Type.STRING, description: "Parent APG IV / PPG I family" },
                    parent_order: { type: Type.STRING, description: "Parent order" },
                    common_name: { type: Type.STRING },
                    assessment: { type: Type.STRING, description: "One of: 'Consistent with observations', 'Plausible candidate', 'Uncertain / partial match', 'Weak match'. Never use percentages." },
                    supporting_characters: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Supplied characters consistent with this candidate" },
                    contradicting_characters: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Supplied characters conflicting with or anomalous in this candidate" },
                    missing_evidence: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Unobserved or unsure characters still needed to confirm or exclude this candidate" },
                    diagnostic_characters: { type: Type.STRING, description: "Key diagnostic features of this taxon" },
                    differential_diagnosis: { type: Type.STRING, description: "How this candidate separates from the other remaining candidates" },
                    regional_notes: { type: Type.STRING, description: "Geographic plausibility note (without claiming unlisted taxa cannot occur)" },
                    possible_subtaxa: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          rank: { type: Type.STRING },
                          notes: { type: Type.STRING },
                        },
                        required: ['name', 'rank', 'notes'],
                      },
                    },
                  },
                  required: [
                    'name',
                    'rank',
                    'assessment',
                    'supporting_characters',
                    'contradicting_characters',
                    'missing_evidence',
                    'diagnostic_characters',
                    'differential_diagnosis',
                  ],
                },
              },
              what_to_examine_next: {
                type: Type.ARRAY,
                description: "Prioritized 2 to 5 observations that separate remaining candidates",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    priority: { type: Type.NUMBER },
                    feature: { type: Type.STRING },
                    organ: { type: Type.STRING },
                    what_to_look_for: { type: Type.STRING },
                    why_it_separates_candidates: { type: Type.STRING },
                  },
                  required: ['priority', 'feature', 'organ', 'what_to_look_for', 'why_it_separates_candidates'],
                },
              },
              followup_questions: {
                type: Type.ARRAY,
                description: "0 to 4 adaptive follow-up questions tailored to the supported group and remaining candidates",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    id: { type: Type.STRING },
                    prompt: { type: Type.STRING },
                    target_organ: { type: Type.STRING },
                    why_asked: { type: Type.STRING },
                    options: { type: Type.ARRAY, items: { type: Type.STRING } },
                  },
                  required: ['id', 'prompt', 'target_organ', 'why_asked', 'options'],
                },
              },
              taxonomic_notes: { type: Type.STRING },
              comparison_rows: {
                type: Type.ARRAY,
                description: "3 to 6 diagnostic characters comparing the supplied specimen state against the remaining candidates",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    character: { type: Type.STRING },
                    organ: { type: Type.STRING },
                    specimen_state: { type: Type.STRING, description: "Observed specimen state from supplied notes, or 'Not observed'" },
                    matching_followup_id: { type: Type.STRING, description: "Optional id of matching followup_questions entry" },
                    candidate_states: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          taxon_name: { type: Type.STRING },
                          expected_state: { type: Type.STRING },
                          status: { type: Type.STRING, description: "'match', 'conflict', or 'unexamined'" },
                        },
                        required: ['taxon_name', 'expected_state', 'status'],
                      },
                    },
                  },
                  required: ['character', 'organ', 'specimen_state', 'candidate_states'],
                },
              },
              recommended_literature: {
                type: Type.ARRAY,
                items: literatureItemSchema,
              },
            },
            required: [
              'supported_identification',
              'supporting_evidence',
              'analysis_summary',
              'candidates',
              'what_to_examine_next',
              'followup_questions',
            ],
          },
        },
      });

      const parsed = parseJsonStrict<unknown>(response.text || '', 'specimen identification');
      const validated = validateIdentifyResult(parsed);
      const specimenRecord: SpecimenRecord = {
        notes,
        selectedTraits: characters,
        locality: location,
        followups: followupObservations,
      };
      const result = auditIdentifyEvidence(validated, specimenRecord);
      const sources = extractSources(response);
      result.provenance = buildSourceProvenance(useWebSearch, sources, 'identify');
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in identifySpecimen:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverSuggestNextCharacters(
  selectedCharacters: string[],
  availableCharacters: string[]
): Promise<{ id: string; reasoning: string }[]> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: `Currently observed morphological characters: ${selectedCharacters.join(', ')}.
Available candidate characters: ${availableCharacters.join(', ')}.
Suggest up to 3 high-value characters to examine next that provide the greatest discriminatory power for resolving taxonomic identity.`,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel(), ThinkingLevel.LOW),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                id: { type: Type.STRING, description: "Exact character ID from the provided candidate list" },
                reasoning: { type: Type.STRING, description: "Botanical rationale explaining why evaluating this character resolves ambiguity" },
              },
              required: ["id", "reasoning"]
            },
          },
        },
      });

      return safeJsonParse<any[]>(response.text || '[]', []);
    } catch (error) {
      console.error("Gemini API Error in suggestNextCharacters:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverExplainCharacter(characterLabel: string): Promise<string> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: `Provide a clear, articulate botanical definition and diagnostic significance for the morphological character "${characterLabel}". Balance precise organography with an accessible explanation of its taxonomic value.`,
        config: { 
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel(), ThinkingLevel.LOW)
        },
      });
      return response.text || '';
    } catch (error) {
      console.error("Gemini API Error in explainCharacter:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverLookupAuthority(query: string, useWebSearch: boolean = false): Promise<{ result: AuthorProfile; sources: any[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: `Provide an authoritative botanical biography and bibliographic profile for the author or standard abbreviation "${query}".
Summarize their primary taxonomic contributions, career milestones, historical context among contemporaries, associated herbarium collections, and major published works in clear, objective biographical prose.`,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useWebSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              fullName: { type: Type.STRING, description: "Full name of the botanist/author" },
              standardAbbreviation: { type: Type.STRING, description: "Standard IPNI / Brummitt & Powell abbreviation" },
              lifespan: { type: Type.STRING, description: "Birth and death years (e.g. '1707–1778')" },
              nationality: { type: Type.STRING, description: "Nationality" },
              birthPlace: { type: Type.STRING, description: "Birth place" },
              deathPlace: { type: Type.STRING, description: "Death place" },
              mainContribution: { type: Type.STRING, description: "A clear, comprehensive overview of the botanist's primary taxonomic contributions, publications, and lasting biological legacy" },
              biography: { type: Type.STRING, description: "A well-structured multi-paragraph Markdown biography covering education, expeditions, major discoveries, and institutional appointments in objective, informative prose" },
              historicalContext: { type: Type.STRING, description: "An objective account of the taxonomic landscape of their era, intellectual debates, and professional relationships with contemporaries" },
              almaMater: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Universities or institutions attended" },
              institutions: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Institutions, academies, or herbaria where they worked" },
              focusAreas: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Key taxonomic groups or regions of study" },
              awards: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Honors and awards received" },
              fieldWorkRegions: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Geographic regions of fieldwork/expeditions" },
              majorWorks: {
                type: Type.ARRAY,
                description: "Major publications and monographs",
                items: {
                  type: Type.OBJECT,
                  properties: { year: { type: Type.STRING }, title: { type: Type.STRING } },
                  required: ["year", "title"]
                },
              },
              taxaDescribed: {
                type: Type.ARRAY,
                description: "Verified notable taxa described by this author",
                items: {
                  type: Type.OBJECT,
                  properties: { name: { type: Type.STRING }, rank: { type: Type.STRING } },
                  required: ["name", "rank"]
                },
              },
              eponymousTaxa: {
                type: Type.ARRAY,
                description: "Taxa named in honor of this author",
                items: {
                  type: Type.OBJECT,
                  properties: { name: { type: Type.STRING }, rank: { type: Type.STRING }, reason: { type: Type.STRING } },
                  required: ["name", "rank"]
                },
              },
              herbariaCollections: {
                type: Type.ARRAY,
                description: "Herbaria housing their type specimens or primary collections (Index Herbariorum codes)",
                items: {
                  type: Type.OBJECT,
                  properties: { abbreviation: { type: Type.STRING }, institution: { type: Type.STRING } },
                  required: ["abbreviation", "institution"]
                },
              },
              taxonomicNotes: { type: Type.STRING, description: "Nomenclatural or taxonomic notes" },
              notableMentors: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Influential mentors" },
              notableStudents: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Prominent students" },
              relatedBotanists: {
                type: Type.ARRAY,
                description: "Associated contemporaries or collaborators",
                items: {
                  type: Type.OBJECT,
                  properties: { name: { type: Type.STRING }, connection: { type: Type.STRING } },
                  required: ["name", "connection"]
                },
              },
            },
            required: ['fullName', 'standardAbbreviation', 'lifespan', 'nationality', 'mainContribution', 'biography'],
          },
        },
      });

      const result = safeJsonParse<AuthorProfile>(response.text || '{}');
      const sources = extractSources(response);
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in lookupAuthority:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverGenerateLocalityProfile(locationInput: string): Promise<{ result: LocalityProfile; sources: GroundingSource[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: `Generate a concise, botanically accurate place and flora overview for "${locationInput}".

Requirements:
1. Place validation & scope:
   - If "${locationInput}" is nonsensical or does not correspond to a real geographic place or valid coordinates, set location_details.is_valid_place to false and explain in location_details.resolution_warning.
   - Classify location_details.scope_type accurately ('point', 'city', 'mountain', 'locality', or 'region') and state geographic_scope_summary clearly (e.g., 'Metropolitan area', 'Mountain massif (0-784 m)', 'Within 35 km of coordinates', 'Neotropical savanna biome').
   - Provide accurate representative decimal latitude, longitude, and DMS coordinates.
2. Botanical overview:
   - Provide one concise summary paragraph (2-4 sentences) and 2-5 principal_habitats actually characteristic of the place.
3. Characteristic plants (NOT a complete checklist):
   - List 8-12 source-supported, non-duplicated representative plants associated with the place.
   - Keep growth_form, habitat_association, and regional_status strictly distinct:
     * NEVER label a notable species, common native, or soil/substrate specialist as 'Endemic' unless it is truly restricted geographically to this place.
     * Put substrate affinities (e.g., serpentine, chalk, coastal marsh, urban stonework) in habitat_association, not in regional_status.
4. Environmental context & elevation zones:
   - Populate environmental_context concisely for expandable inspection.
   - ONLY populate elevation_zones when significant elevational relief creates distinct vegetation belts (such as mountains or steep escarpments). For flat cities, plains, coastal lowlands, or point searches without major elevation gradients, leave elevation_zones as an empty array [].
   - Do not invent generic filler sections.
5. Suggested literature:
   - List 1-4 authentic regional Floras, checklists, or identification guides.`,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: [{ googleSearch: {} }],
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              location_details: {
                type: Type.OBJECT,
                properties: {
                  is_valid_place: { type: Type.BOOLEAN, description: "False if query is invalid/non-existent place; true otherwise" },
                  resolution_warning: { type: Type.STRING, description: "Explanation if place cannot be resolved or has geographic ambiguity" },
                  resolved_name: { type: Type.STRING, description: "Formal resolved geographic name" },
                  scope_type: { type: Type.STRING, description: "One of: 'point', 'locality', 'city', 'region', 'mountain'" },
                  geographic_scope_summary: { type: Type.STRING, description: "Concise description of spatial scale and area covered" },
                  coordinates_dms: { type: Type.STRING, description: "DMS formatted coordinates" },
                  latitude: { type: Type.NUMBER, description: "Decimal latitude" },
                  longitude: { type: Type.NUMBER, description: "Decimal longitude" }
                },
                required: ["is_valid_place", "resolved_name", "scope_type", "geographic_scope_summary", "coordinates_dms"]
              },
              botanical_overview: {
                type: Type.OBJECT,
                properties: {
                  summary: { type: Type.STRING, description: "One fluent, direct paragraph (2-4 sentences) introducing the place's vegetation and flora. Open with the landscape and plant life itself rather than 'This overview summarizes...'." },
                  principal_habitats: {
                    type: Type.ARRAY,
                    description: "2 to 5 principal plant habitats actually present at this place",
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        name: { type: Type.STRING, description: "Concise habitat name (e.g. 'Chalk grassland', 'Urban parks and walls')" },
                        summary: { type: Type.STRING, description: "1-sentence summary of vegetation character and substrate" }
                      },
                      required: ["name", "summary"]
                    }
                  }
                },
                required: ["summary", "principal_habitats"]
              },
              characteristic_plants: {
                type: Type.ARRAY,
                description: "8 to 12 deduplicated representative plant examples associated with this place",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    scientific_name: { type: Type.STRING, description: "Accepted scientific name (binomial)" },
                    common_name: { type: Type.STRING, description: "Standard common name if any" },
                    growth_form: { type: Type.STRING, description: "e.g. 'Tree', 'Shrub', 'Herbaceous', 'Graminoid', 'Fern', 'Climber'" },
                    habitat_association: { type: Type.STRING, description: "Typical habitat or substrate at this place" },
                    regional_status: { type: Type.STRING, description: "One of: 'Native', 'Introduced / Naturalized', 'Endemic', 'Notable / Localized', 'Cultivated / Urban', 'Status uncertain'. Use 'Endemic' ONLY with strict geographic restriction evidence." },
                    notes: { type: Type.STRING, description: "Optional brief diagnostic or ecological note" }
                  },
                  required: ["scientific_name", "growth_form", "habitat_association", "regional_status"]
                }
              },
              environmental_context: {
                type: Type.OBJECT,
                properties: {
                  climate: { type: Type.STRING, description: "Climate classification and precipitation pattern" },
                  soil_and_substrate: { type: Type.STRING, description: "Dominant soils, bedrock, or substrates" },
                  elevation_range: { type: Type.STRING, description: "Elevation range in meters" },
                  ecoregion: { type: Type.STRING, description: "Terrestrial ecoregion name" },
                  geographic_context: { type: Type.STRING, description: "Biogeographic and physiographic setting" },
                  collecting_and_phenology: { type: Type.STRING, description: "Primary flowering/fruiting and field observation window" },
                  conservation_and_protected_areas: { type: Type.STRING, description: "Key reserves, designations, or conservation context" },
                  historical_notes: { type: Type.STRING, description: "Brief botanical exploration or floristic history" },
                  ecological_threats: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Documented pressures or invasive species" }
                }
              },
              elevation_zones: {
                type: Type.ARRAY,
                description: "Populate ONLY when significant elevation gradient produces distinct vegetation belts; empty array otherwise",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING, description: "Vegetation belt name" },
                    elevation_range: { type: Type.STRING, description: "Elevational range in meters" },
                    description: { type: Type.STRING, description: "Concise vegetation and microclimate summary" },
                    characteristic_taxa: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Representative taxa in this belt" }
                  },
                  required: ["name", "elevation_range", "description"]
                }
              },
              recommended_literature: {
                type: Type.ARRAY,
                description: "1 to 4 authentic regional Floras, checklists, or identification guides",
                items: literatureItemSchema
              }
            },
            required: ["location_details", "botanical_overview", "characteristic_plants"],
          },
        },
      });

      const parsed = parseJsonStrict<unknown>(response.text || '', 'place overview');
      const result = validateLocalityProfile(parsed);
      const sources = extractSources(response);
      result.provenance = buildSourceProvenance(true, sources, 'locality');
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in generateLocalityProfile:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverGenerateQuizDistractors(correctTaxon: string): Promise<string[]> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    const prompt = `For a botanical identification quiz where the correct taxon is "${correctTaxon}", suggest 3 plausible, morphologically similar taxa at the same taxonomic rank that represent realistic identification challenges.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: prompt,
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel(), ThinkingLevel.LOW),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: { type: Type.STRING }
          }
        }
      });
      return safeJsonParse<string[]>(response.text || '[]');
    } catch (error) {
      console.error("Gemini API Error in generateQuizDistractors:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverEvaluateQuizAnswer(correctTaxon: string, guessedTaxon: string): Promise<string> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    const prompt = `The user chose "${guessedTaxon}" for a photo of "${correctTaxon}".
In 2-3 clear, natural sentences, explain the main visual and morphological differences separating "${correctTaxon}" from "${guessedTaxon}". Jump straight into what to look for—no robotic framing or filler.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: prompt,
        config: { 
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel(), ThinkingLevel.LOW)
        }
      });
      return response.text || '';
    } catch (error) {
      console.error("Gemini API Error in evaluateQuizAnswer:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverGenerateTaxonGuide(
  inputText: string,
  useSearch: boolean = true
): Promise<{ result: string; sources: GroundingSource[]; provenance: SourceProvenance }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        config: {
          systemInstruction: SYSTEM_PROMPT,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useSearch ? [{ googleSearch: {} }] : undefined,
        },
        contents: [{ role: 'user', parts: [{ text: inputText }] }],
      });
      const text = (response.text || '').trim();
      if (!text) {
        throw new Error('Empty response received while generating custom botanical guide.');
      }
      const sources = extractSources(response);
      const provenance = buildSourceProvenance(useSearch, sources, 'custom_guide');
      return { result: text, sources, provenance };
    } catch (error) {
      console.error("Gemini API Error in generateTaxonGuide:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverGenerateStructuredTaxonGuide(
  taxon: string, 
  locality: string, 
  useSearch: boolean,
  filters?: string[],
  coverageScope: 'comprehensive' | 'curated' | 'groups' = 'comprehensive',
  specimenRecord?: SpecimenRecord,
  taxonConcept?: TaxonConceptHandoff
): Promise<{ result: GeneratedGuideStructured; sources: any[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    try {
      let promptConfig = '';
      if (filters && filters.length > 0) {
        promptConfig = `\nActive Taxonomic Constraints & Filters:\n${filters.map((f, i) => `${i + 1}. ${f}`).join('\n')}`;
        if (filters.some((f) => /herbarium/i.test(f))) {
          promptConfig += `\n- HERBARIUM MATERIAL CONSTRAINT: Prioritize characters reliably preserved on pressed, dried herbarium specimens (e.g., indumentum/trichomes, venation, stipules, persistent bracts/calyx, dry fruit/seed architecture, and measurable dimensions allowing minor drying shrinkage). Avoid relying as primary key leads on fleeting fresh characters (living petal hue, scent, watery vs milky sap, turgid tissue texture, or 3D whole-plant posture).`;
        } else if (filters.some((f) => /fresh material/i.test(f))) {
          promptConfig += `\n- FRESH MATERIAL CONSTRAINT: Leverage diagnostic characters best observed on living plants in the field (living corolla/anther color, odor, exudate/sap, tissue texture, 3D posture) alongside standard morphological traits.`;
        }
      }

      const specimenSummary = specimenRecord ? formatSpecimenSummary(specimenRecord) : '';
      const specimenContextBlock = specimenSummary
        ? `\n\nCarried Specimen Observations from Identify (Context to emphasize relevant characters in the key/profiles—DO NOT exclude legitimate regional congeners solely because they lack these notes):\n${specimenSummary}`
        : '';

      const conceptBlock = taxonConcept
        ? `\n\nTaxonomic Concept Context:\n- Submitted/requested name: ${taxonConcept.submittedName}\n- Current accepted name: ${taxonConcept.acceptedName}${
            taxonConcept.synonyms && taxonConcept.synonyms.length > 0
              ? `\n- Widely used synonyms/aliases: ${taxonConcept.synonyms.join(', ')}`
              : ''
          }\n- Ensure the treated taxa and key leads remain coherent across these synonymized names.`
        : '';

      let scopeGuidance = '';
      if (coverageScope === 'curated') {
        scopeGuidance = `\nCoverage Preference: Curated subset. Present the 10-15 most dominant, ecologically widespread, or indicator taxa occurring in "${locality}", while clearly identifying any omitted sections or rare endemics in the taxon overview.`;
      } else if (coverageScope === 'groups') {
        scopeGuidance = `\nCoverage Preference: Subgeneric Sections / Species Groups. For this high-diversity taxon in "${locality}", organize the treatment and key around recognized subgenera, sections, or species complexes (e.g. keying down to sections or sectional representatives) so the entire diversity is systematically accessible.`;
      } else {
        // Default: comprehensive
        scopeGuidance = `\nCoverage Preference: Comprehensive Regional Coverage.
CRITICAL TAXONOMIC COMPLETENESS & SPECIES RETENTION MANDATE:
- DO NOT artificially restrict or cap the number of species retained! Too often, guides are artificially throttled down to only 4-6 species when there are 8, 10, 12, or 15 relevant taxa in the given region. If there are 10-12 relevant native and established naturalized taxa of "${taxon}" in "${locality}", treat and key out ALL of them. Covering 10-18 species is completely feasible and expected by botanists and field workers.
- Do not stop at just 5 or 6 common species if there are additional relevant species present in the region!
- However, if "${taxon}" in "${locality}" is truly mega-diverse with 40-50+ taxa (such as huge genera like Carex, Astragalus, or broad families like Asteraceae), use professional botanical judgment: either present a curated subset of 15-25 dominant/indicator species (stating which groups were omitted), or organize the key and profiles into infrageneric sections / species groups.`;
      }

      const prompt = `Generate an authoritative, structured taxonomic identification guide and dichotomous key for "${taxon}" in "${locality}".${scopeGuidance}${promptConfig}${conceptBlock}${specimenContextBlock}

Botanical Requirements:
1. TAXONOMIC COMPLETENESS & SPECIES RETENTION:
   - Identify all native and established naturalized species/taxa of "${taxon}" recorded in "${locality}".
   - Unless the taxon is hyper-diverse (50+ species), do NOT artificially limit the species count to just 4-6 species. If 10-14 taxa occur in the region, include all 10-14 taxa!
   - For hyper-diverse groups (50+ taxa), provide a curated treatment of ~15-25 dominant taxa or divide into recognized infrageneric sections/complexes.
2. OVERVIEW & SCOPE STATEMENT:
   - Provide a comprehensive botanical overview setting the regional taxonomic context, morphological characteristics, and explicitly stating the taxonomic scope (e.g., number of treated taxa, native vs introduced status, and any omitted sister taxa).
3. PARALLEL DICHOTOMOUS KEY & NOMENCLATURAL CONSISTENCY:
   - Build a comprehensive, symmetrical bracketed dichotomous key where EVERY lead contrasts parallel characters and leads directly to either a couplet ID or one of the treated species.
   - Every single species or group in "species_profiles" MUST use the exact same name in "dichotomous_key" terminals (do NOT use one synonym in "species_profiles" and a different synonym in "dichotomous_key" without listing the alias in "synonyms").
   - Whenever a species has widely used regional Flora synonyms (e.g., Duchesnea indica for Potentilla indica), list those in "synonyms" and clarify the accepted name.
4. SUBORDINATE PROFILES:
   - Detailed species profiles with diagnostic morphological characters, precise metric measurements, and local habitat/ecology for each treated taxon.
5. VOUCHERS & AUTHENTIC LITERATURE:
   - Practical field voucher documentation cues and authentic regional Flora literature.`;

      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              guide_metadata: {
                type: Type.OBJECT,
                properties: {
                  target_taxon: { type: Type.STRING, description: "Scientific name of the treated taxon" },
                  target_locality: { type: Type.STRING, description: "Treated geographic region" },
                  verification_summary: { type: Type.STRING, description: "Taxonomic verification statement against regional Floras" },
                  coverage_scope: { type: Type.STRING, description: "Explicit summary of taxonomic coverage (e.g., 'Comprehensive treatment of all 11 recognized native and naturalized species of Acer in California' or 'Curated treatment of 18 dominant species across 4 subgeneric sections out of ~55 regional Carex taxa')" },
                  total_taxa_treated: { type: Type.INTEGER, description: "Total count of taxa treated in this guide" }
                },
                required: ["target_taxon", "target_locality", "verification_summary"]
              },
              taxon_overview: { type: Type.STRING, description: "A fluent, direct botanical overview of the group in this region—opening with the plants themselves (habit, key field characters, regional diversity, ecological setting, and taxonomic scope) without stiff preamble like 'This guide provides a comprehensive treatment of...'." },
              species_profiles: {
                type: Type.ARRAY,
                description: "Profiles of subordinate species or infrageneric groups present in the region. Treat ALL relevant native and established naturalized taxa (typically 8–18 taxa when feasible). Do not restrict to only 4-6 species if 10-14 taxa occur in the region. For mega-diverse groups (30+ taxa), present 15-25 key dominant species or group complexes.",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    scientific_name: { type: Type.STRING, description: "Accepted binomial name or infrageneric taxon name (matching dichotomous_key terminal)" },
                    accepted_name: { type: Type.STRING, nullable: true, description: "Current POWO/WFO accepted name if scientific_name is a regional alias" },
                    synonyms: { type: Type.ARRAY, items: { type: Type.STRING }, description: "Widely used synonyms or alternate Flora names (e.g. Duchesnea indica)" },
                    common_name: { type: Type.STRING, nullable: true, description: "Vernacular name" },
                    habitat_and_ecology: { type: Type.STRING, description: "Clear, factual description of local microhabitats, elevation bands, soil preferences, and associated plant communities" },
                    key_diagnostics: { type: Type.STRING, description: "Decisive diagnostic morphological characters distinguishing it from local congeners" }
                  },
                  required: ["scientific_name", "habitat_and_ecology", "key_diagnostics"]
                }
              },
              dichotomous_key: {
                type: Type.ARRAY,
                description: "Parallel bracketed dichotomous key with symmetrical couplets that completely keys out all taxa treated in species_profiles without omitting any treated species.",
                items: {
                  type: Type.OBJECT,
                  properties: {
                    couplet_id: { type: Type.STRING, description: "Couplet identifier (e.g. '1', '2', '3')" },
                    lead_a: {
                      type: Type.OBJECT,
                      properties: { 
                        statement: { type: Type.STRING, description: "Lead statement (e.g. 'Leaves palmately 5-lobed; samara wings diverging at 90°')" }, 
                        destination: { type: Type.STRING, description: "Next couplet ID (e.g. '2') or terminal species/group name" } 
                      },
                      required: ["statement", "destination"]
                    },
                    lead_b: {
                      type: Type.OBJECT,
                      properties: { 
                        statement: { type: Type.STRING, description: "Contrasting lead statement with parallel characters (e.g. 'Leaves unlobed or 3-lobed; samara wings parallel or diverging at <45°')" }, 
                        destination: { type: Type.STRING, description: "Next couplet ID (e.g. '3') or terminal species/group name" } 
                      },
                      required: ["statement", "destination"]
                    }
                  },
                  required: ["couplet_id", "lead_a", "lead_b"]
                }
              },
              field_documentation_guide: { 
                type: Type.ARRAY, 
                items: { type: Type.STRING },
                description: "Essential photographic or morphological details required for herbarium-grade voucher documentation"
              },
              recommended_literature: {
                type: Type.ARRAY,
                description: "Array of 2-5 authoritative identification resources, premier regional Flora accounts, and published monographs covering this taxon in this region.",
                items: literatureItemSchema
              }
            },
            required: ["guide_metadata", "taxon_overview", "species_profiles", "dichotomous_key", "field_documentation_guide", "recommended_literature"]
          }
        }
      });

      const parsed = parseJsonStrict<unknown>(response.text || '', 'structured taxonomic guide');
      const validated = validateStructuredGuide(parsed);
      const { sources, groundingSupports } = extractSourcesAndSupports(response);
      const result = attachGroundingSupportsToGuide(validated, groundingSupports);
      if (taxonConcept) {
        result.taxon_concept = taxonConcept;
      }
      result.provenance = buildSourceProvenance(useSearch, sources, 'guide');
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in generateStructuredTaxonGuide:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}

export async function serverCompareGuideTaxa(
  taxa: { scientific_name: string; common_name?: string | null; key_diagnostics?: string; habitat_and_ecology?: string }[],
  locality: string,
  activeFilters: string[] = [],
  useSearch: boolean = true,
  specimenRecord?: SpecimenRecord
): Promise<{ result: GuideSubsetComparison; sources: GroundingSource[] }> {
  return retryWithBackoff(async () => {
    const ai = getGenAI();
    const taxonNames = taxa.map((t) => t.scientific_name);
    const specimenSummary = specimenRecord ? formatSpecimenSummary(specimenRecord) : '';

    const prompt = `You are an expert botanical taxonomist building a decisive subset comparison for an identification guide.

Selected Taxa to compare (${taxa.length} taxa):
${taxa.map((t) => `- ${t.scientific_name}${t.common_name ? ` (${t.common_name})` : ''}\n  Diagnostics from guide: ${t.key_diagnostics || 'Not provided'}\n  Habitat/Ecology: ${t.habitat_and_ecology || 'Not provided'}`).join('\n')}

Regional Context / Locality:
${locality || 'General / Not specified'}

Active Specimen Constraints / Filters:
${activeFilters.length > 0 ? activeFilters.join('; ') : 'None (all characters permitted)'}
${
  specimenSummary
    ? `\nSupplied Specimen Observations (evaluate candidate separation directly against these observations, keeping unexamined traits marked Not observed):\n${specimenSummary}`
    : ''
}

Botanical Comparison Requirements:
1. "fastest_distinction_summary":
   - 2-3 direct, natural sentences highlighting the quickest reliable character separating these taxa in the field or herbarium.
   - Name the exact organ and contrast (e.g., leaf venation, trichomes, perianth count, fruit wings) without stiff boilerplate preamble.
2. "what_to_examine_next":
   - An ordered list of 3-5 high-priority, concrete diagnostic checks for a botanist holding a specimen or loupe.
   - Include the target organ, recommended observation method (e.g. 10x hand lens, millimeter ruler, gross observation), and what character states indicate which species.
3. "matrix_rows":
   - Array of comparative morphological characters. Rank Decisive diagnostic differences first, followed by Strong, Secondary, and optional Shared characters.
   - For every character row, provide an exact state for EACH of the ${taxa.length} taxa in the order: [${taxonNames.join(', ')}].
   - Include precise metric measurements with units (e.g. "petioles 3–7 cm long; blades 8–15 × 6–12 cm").
   - If a character state is unknown or unsupported by evidence, specify "Not established" (and set is_uncertain: true) rather than inventing differences.
   - Note any character state overlap or seasonal dependence in "overlap_notes".
   - If active constraints specify "Vegetative characters only" or similar, prioritize vegetative rows and clearly state when flowers/fruits are required to confirm ID.
   - If active constraints specify "Herbarium material", prioritize dry-preserved morphological characters and explicitly note in "overlap_notes" or "constraints_advisory" any traits (corolla hue, odor, exudate) degraded by pressing and drying.
   - Do NOT fabricate bibliography citations or claim unverified publications were consulted.
4. "limitations":
   - 2-4 critical field limitations: overlapping measurement ranges, hybrids, juvenile foliage variation, or seasonal requirements.
5. "constraints_advisory":
   - If active constraints (like vegetative only or herbarium material) make confident separation impossible between any pair, explicitly advise what reproductive material, phenological stage, or living-plant observation is needed.`;

    try {
      const response = await ai.models.generateContent({
        model: getConfiguredGeminiModel(),
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        config: {
          systemInstruction: SYSTEM_TAXONOMIST_INSTRUCTION,
          ...getThinkingConfig(getConfiguredGeminiModel()),
          tools: useSearch ? [{ googleSearch: {} }] : undefined,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              taxa: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    scientific_name: { type: Type.STRING },
                    common_name: { type: Type.STRING, nullable: true },
                    family: { type: Type.STRING, nullable: true },
                  },
                  required: ['scientific_name'],
                },
              },
              fastest_distinction_summary: {
                type: Type.STRING,
                description: '2-3 direct, fluent sentences stating the quickest reliable distinction separating these taxa.',
              },
              what_to_examine_next: {
                type: Type.ARRAY,
                description: 'Ordered checklist of concrete field examinations to resolve identification.',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    priority: { type: Type.INTEGER },
                    action: { type: Type.STRING, description: 'Action command, e.g. Inspect underside of mature leaves' },
                    target_organ: { type: Type.STRING, description: 'Organ examined, e.g. Leaf abaxial surface' },
                    lens_or_technique: { type: Type.STRING, description: 'Technique, e.g. 10x hand lens or millimeter scale' },
                    expected_outcomes: { type: Type.STRING, description: 'What to look for across the taxa' },
                  },
                  required: ['priority', 'action', 'target_organ', 'expected_outcomes'],
                },
              },
              matrix_rows: {
                type: Type.ARRAY,
                description: 'Decisive morphological comparison rows ranked by diagnostic power.',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    character_name: { type: Type.STRING, description: 'Name of morphological character, e.g. Leaf blade margin' },
                    category: { type: Type.STRING, description: 'Vegetative, Floral, Fruit/Seed, or Phenology/Ecology' },
                    diagnostic_importance: {
                      type: Type.STRING,
                      enum: ['Decisive', 'Strong', 'Secondary', 'Shared'],
                      description: 'Rank of diagnostic utility.',
                    },
                    observation_method: { type: Type.STRING, description: 'Observation technique or tool' },
                    relevant_life_stage: { type: Type.STRING, description: 'Applicable life stage' },
                    states: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          scientific_name: { type: Type.STRING },
                          state: { type: Type.STRING },
                          is_uncertain: { type: Type.BOOLEAN },
                        },
                        required: ['scientific_name', 'state'],
                      },
                    },
                    overlap_notes: { type: Type.STRING, nullable: true },
                  },
                  required: ['character_name', 'diagnostic_importance', 'states'],
                },
              },
              limitations: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: 'Known limitations, overlaps, and variation.',
              },
              constraints_advisory: {
                type: Type.STRING,
                nullable: true,
                description: 'Advisory if active constraints limit separation.',
              },
            },
            required: ['taxa', 'fastest_distinction_summary', 'what_to_examine_next', 'matrix_rows', 'limitations'],
          },
        },
      });

      const parsed = parseJsonStrict<unknown>(response.text || '', 'subset taxon comparison');
      const result = validateSubsetComparison(parsed);
      if (specimenRecord) {
        result.specimen_record = specimenRecord;
      }
      const sources = extractSources(response);
      result.provenance = buildSourceProvenance(useSearch, sources, 'subset_comparison');
      return { result, sources };
    } catch (error) {
      console.error("Gemini API Error in serverCompareGuideTaxa:", error);
      throw new Error(cleanErrorMessage(error));
    }
  });
}


