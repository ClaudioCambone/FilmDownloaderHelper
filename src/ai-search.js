import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { z } from "zod";

export const aiSearchSchema = z.object({
  ready: z.boolean().describe("True only when a specific title and content type are identified"),
  title: z.string().trim().min(1).max(200).nullable(),
  kind: z.enum(["movie", "show"]).nullable(),
  quality: z.enum(["480p", "720p", "1080p", "2160p"]).nullable(),
  lang: z.string().regex(/^[a-z]{2,3}(-(?:\d{3}|[A-Za-z]{2}))?$/).nullable(),
  season: z.number().int().min(0).nullable(),
  episode: z.number().int().min(0).nullable(),
  clarification: z.string().trim().min(1).max(400).nullable(),
});

const instructions = `Interpreta una richiesta di ricerca film o serie TV per un bot Telegram.
Restituisci solo i campi previsti dallo schema. Usa la conversazione per raccogliere i filtri.
Non inventare un titolo partendo da indizi vaghi: se non e' identificato con chiarezza,
ready=false e clarification contiene una breve domanda in italiano.
Con un titolo esplicito e un tipo identificabile usa ready=true; filtri non specificati=null.
Non scegliere lingua o qualita' al posto dell'utente. Italiano=it, inglese=en, 4K=2160p,
Full HD=1080p. Lingua originale o qualsiasi lingua=null. Tutta la stagione: episode=null.
Un episodio richiede una stagione: se manca, chiedila. Non generare URL o magnet.
Non affermare di aver cercato online: la ricerca API avviene solo dopo la tua risposta.`;

export function createAiSearchParser(config, model) {
  let structuredModel;
  return async function parseAiSearch(history) {
    if (!config.geminiApiKey && !model) {
      throw new Error("Configura GEMINI_API_KEY per usare /findai.");
    }
    structuredModel ??= (model || new ChatGoogleGenerativeAI({
      apiKey: config.geminiApiKey,
      model: config.geminiSearchModel || config.geminiModel,
      temperature: 0,
      maxRetries: 1,
    })).withStructuredOutput(aiSearchSchema, { name: "film_search" });
    const result = aiSearchSchema.parse(await structuredModel.invoke([
      ["system", instructions],
      ...history.map(({ role, content }) => [role === "assistant" ? "ai" : "human", content]),
    ], { signal: AbortSignal.timeout(config.geminiTimeoutMs) }));
    if (result.ready && (!result.title || !result.kind || (result.episode !== null && result.season === null))) {
      throw new Error("Parametri AI incompleti. Specifica titolo, film o serie ed eventuale stagione.");
    }
    return result;
  };
}