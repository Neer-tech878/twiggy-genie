/**
 * Lightweight zero-dependency NLP engine (Bag-of-Words + bigrams + cosine similarity).
 * Runs in < 1 ms with ZERO LLM API cost:
 *  1) Semantic pre-cache matching (hits cached read-only results for near-duplicate queries)
 *  2) Grounded dish-name ranking (ensures "want to eat biryani" ALWAYS picks a real Biryani,
 *     never Rasmalai from "Biryani Express"!)
 */

const NLP_STOP_WORDS = new Set([
  "i", "me", "my", "am", "im", "want", "wanna", "need", "eat", "order", "get", "give",
  "bring", "buy", "add", "find", "search", "show", "list", "suggest", "recommend", "please",
  "plz", "pls", "a", "an", "the", "to", "of", "for", "from", "in", "on", "with", "and", "or",
  "some", "something", "anything", "me", "good", "nice", "tasty", "hot", "food", "dish",
  "meal", "lunch", "dinner", "breakfast", "snack", "snacks", "under", "below", "less", "than",
  "max", "within", "budget", "minutes", "minute", "mins", "min", "arrives", "arrive", "fast",
  "quick", "is", "are", "be", "it", "this", "that", "no", "not", "without", "free", "bina",
  "kar", "do", "de", "daal", "batao", "chahiye", "khana", "rs", "inr", "rupees", "veg",
  "vegetarian", "jain", "nonveg", "non", "eggetarian",
]);

const SYNONYMS: Record<string, string> = {
  biryanis: "biryani",
  briyani: "biryani",
  biriyani: "biryani",
  dosas: "dosa",
  idlis: "idli",
  vadas: "vada",
  parathas: "paratha",
  parotta: "paratha",
  noodles: "noodle",
  noodle: "noodle",
  prawns: "prawn",
  shrimp: "prawn",
  eggs: "egg",
  anda: "egg",
  desserts: "dessert",
  sweets: "sweet",
  mithai: "sweet",
  salads: "salad",
  burgers: "burger",
  pizzas: "pizza",
  teekha: "spicy",
  tikha: "spicy",
  mirch: "spicy",
  halka: "mild",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
};

export function tokenizeNlp(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((t) => SYNONYMS[t] ?? t)
    .filter((t) => t.length >= 2 && !NLP_STOP_WORDS.has(t));
  return cleaned;
}

export function buildBagOfWordsVector(text: string): Map<string, number> {
  const vec = new Map<string, number>();
  const tokens = tokenizeNlp(text);
  for (const tok of tokens) {
    vec.set(tok, (vec.get(tok) ?? 0) + 1);
  }
  // Add word bigrams for higher precision (e.g., "masala dosa", "prawn curry", "paneer biryani")
  for (let i = 0; i < tokens.length - 1; i++) {
    const bg = `${tokens[i]}_${tokens[i + 1]}`;
    vec.set(bg, (vec.get(bg) ?? 0) + 1.25);
  }
  return vec;
}

export function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const [k, va] of a.entries()) {
    magA += va * va;
    const vb = b.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of b.values()) {
    magB += vb * vb;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

export function rankDishesByNlpSimilarity<T extends { name: string; rating?: number }>(
  query: string,
  dishes: T[]
): Array<{ dish: T; score: number }> {
  const qVec = buildBagOfWordsVector(query);
  if (qVec.size === 0) {
    return dishes.map((dish) => ({ dish, score: 1 }));
  }
  return dishes
    .map((dish) => {
      const dVec = buildBagOfWordsVector(dish.name);
      const cos = cosineSimilarity(qVec, dVec);
      const qLower = query.toLowerCase();
      const dLower = dish.name.toLowerCase();
      const substringBoost = qLower.length >= 3 && dLower.includes(qLower) ? 0.5 : 0;
      return {
        dish,
        score: Number((cos + substringBoost).toFixed(4)),
      };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return (b.dish.rating ?? 0) - (a.dish.rating ?? 0);
    });
}
