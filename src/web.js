// Web lookups. The agent asks for one by writing [[WEB: question]]; it runs in
// a separate Claude call that has web search and nothing else, and the answer
// goes straight to the chat. Web text therefore never reaches the session that
// can read and change trainees, and a page can't make the agent act.

export const MAX_LOOKUPS = 2;
const MAX_QUESTION = 300;

/** Pulls [[WEB: …]] out of a reply. */
export function takeWebQuestions(reply) {
  const questions = [];
  const text = String(reply ?? '')
    .replace(/\[\[WEB:\s*([\s\S]+?)\s*\]\]/g, (_, q) => {
      questions.push(q.replace(/\s+/g, ' '));
      return '';
    })
    .trim();
  return { text, questions: [...new Set(questions)].slice(0, MAX_LOOKUPS) };
}

/**
 * Why a question must not leave for the web, or null. The prompt tells the
 * agent to keep people out of it; this stops what can be recognised for sure.
 */
export function privateDetail(question) {
  if (question.length > MAX_QUESTION) return 'too long';
  if (/[^\s@]+@[^\s@]+\.[^\s@]+/.test(question)) return 'email';
  // 9+ digits, also when split by spaces, dashes or dots: a phone or ID number.
  if (/\d(?:[\s().+-]{0,2}\d){8,}/.test(question)) return 'phone or ID number';
  return null;
}
