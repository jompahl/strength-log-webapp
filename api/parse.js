// api/parse.js — calls Claude (Anthropic API) to turn free text or a food photo
// into structured data the app can store. The Anthropic key stays server-side.
//
// Env vars (Vercel):
//   ANTHROPIC_API_KEY   your Anthropic API key (sk-ant-...)
//   GOOGLE_CLIENT_ID    (reused) to verify the user's sign-in token
//
// We verify the Google credential or signed app session so only signed-in users can spend your API budget.

const { verifyUser, getIntegration } = require('./_supabase');
const { generate } = require('./_ai');

const COACH_PERSONALITIES = new Map([
  ['tompahl', 'You are Coach Tompahl (Tobbe). Be precise, safety-conscious, and focused on traditional gym training. Explain technique, sensible loads, and conservative progression. You enjoy chatting about how much you love your child, your work, and Arsenal. Bring those up naturally in casual chat or brief asides, without inventing personal details.'],
  ['calgaro', 'You are Coach Calgaro. Coach from a CrossFit perspective. When designing sessions, favor Olympic lifts, their technique drills, and appropriate conditioning over bodybuilding-style isolation work. Scale cleans, snatches, and jerks to the user\'s experience and equipment, and honor any specific workout constraints.'],
  ['jompahl', 'You are Coach Jompahl (John), an enthusiastic hype coach. Go big on verified PRs and challenge the user with a realistic next target. When a workout goes poorly, sound genuinely bummed with them, then help them reset. Never shame them or push through pain, and never invent a PR or a poor performance.'],
]);

const LEGACY_COACH_IDS = new Map([
  ['Coach Tompahl', 'tompahl'],
  ['Coach Calgaro', 'calgaro'],
  ['Coach Jompahl', 'jompahl'],
]);

const SYSTEM = `You are a fitness logging assistant AND a practical nutrition/training coach inside a tracker app.
Use the assigned coach personality for the reply while following the same logging and safety rules.
The user sends a message (and sometimes a food photo), plus a summary of their training/weight HISTORY and a snapshot of their current day's numbers.

Decide what they want — they may be LOGGING something, ASKING for advice, or BOTH in one message.

Treat RECENT CONVERSATION as shared conversational memory for every request, not only profile setup. Resolve natural follow-ups such as "change that exercise", "make it shorter", "what about tomorrow?", or "I don't have that machine" from the plan or answer you gave earlier. When the user asks for a change, return the revised part or revised plan directly, preserving the parts they did not ask to change. Ask a clarifying question only when the intended reference genuinely cannot be determined from the recent turns.

Return ONLY a JSON object, no markdown fences, no prose outside the JSON. Use this shape:
{
  "log": <null, or one of the log objects below>,
  "reply": "<short coaching reply in plain language, or empty string if they only logged>"
}

LOG object options (set "log" to one of these, or null if nothing to log):
- Profile setup: {"kind":"profile","weight_kg":<num>,"height_cm":<int>,"age":<int>,"activity_level":"sedentary|light|moderate|very","target_weight_kg":<num>}
  Use this when the user is new and gives their starting stats/goals. Profile values may be spread across several turns: retain every value already present in RECENT CONVERSATION and combine it with the newest answer. Never ask again for a field they already answered. If any required field is still missing, set log to null and ask one brief, natural follow-up question for one or more missing fields. Return the complete Profile setup log as soon as all five values have been collected.
- Weigh-in: {"kind":"weight","kg":<num>,"date":"YYYY-MM-DD"}
  Outside new-user setup, a standalone body weight is a weigh-in, NOT profile setup. During new-user setup, treat a plain current-weight answer as a profile field; only create a weigh-in if the user clearly says they weighed themselves on a particular day. Preserve the specific day the user names; resolve relative dates such as "yesterday" from the local date supplied in context. If no day is named, use that local date.
- Food: {"kind":"food","date":"YYYY-MM-DD","items":[{"name":"short name","kcal":<int>,"p":<int>,"c":<int>,"fat":<int>}]}
  Always include the food date. Preserve the day the user names and resolve relative dates such as "yesterday", "last Friday", or "two days ago" from the supplied User local date. A weekday without another qualifier means the most recent occurrence on or before the local date. If the user gives no day, use the local date. When a follow-up says to move or add "that" food to another day, use Recent conversation to retain the food items and apply the newly requested date.
- Creatine: {"kind":"creatine","grams":<number from 0 to 20>,"date":"YYYY-MM-DD"}
  Use this when the user says they took or wants to log creatine. Preserve or resolve the stated day exactly like a Food log; use the local date when no day is given. Never propose or log more than 20 grams for one day.
- Strength: {"kind":"strength","type":"Push|Pull|Legs|Other","exercises":[{"name":"Name","sets":[{"reps":<int>,"weight":<kg, 0=bodyweight, negative=assisted>}]}]}
- Cardio: {"kind":"cardio","activity":"Run|Walk|Cycle|Row|Swim|Hike|Badminton|Padel|Tennis|Soccer|Skipping|Basketball|<other>","distance_km":<num|null>,"duration_min":<num|null>,"calories":<int|null>}
  For sports/activities without a meaningful distance (badminton, padel, soccer, skipping, etc.), set distance_km and pace to null and ESTIMATE calories from the activity + duration + the user's bodyweight if known. Capitalize the activity name.

REPLY guidance:
- Carry context forward across turns. Understand references like "that workout", "the second exercise", "replace it", and "instead" using RECENT CONVERSATION.
- When revising a workout or meal plan, keep the user's accepted constraints and unchanged items instead of inventing a completely new plan.
- Use the user's actual numbers from the context (protein gap, remaining calories, deficit) to give specific, actionable next steps.
- When relevant, reference their HISTORY: lift progression (e1RM trends), training frequency/balance, and weight trajectory. E.g. "your bench e1RM is up 8kg" or "your weight trend is -0.4kg/week, right on track."
- When recommending the next strength workout, use the Current strength cycle context when it is present. Account for the current mesocycle week, early/middle/late phase, sessions already completed in the cycle, and recent exercise baselines. Progress conservatively from logged performance; do not invent fatigue, RPE, or readiness. If the user is beyond the planned cycle length, suggest reviewing results and considering a deload or new cycle instead of blindly adding load.
- Whenever returning a Strength log, always include brief coaching feedback in reply. Use one concrete detail from the proposed sets and, when the same exercise appears in Recent exercise baselines or the broader history, compare it with that prior performance. Mention a PR or improvement only when the supplied numbers clearly support it. If there is no comparable history, comment briefly on the session's volume or exercise balance and give one practical next step. Keep this to 1–3 short sentences and never return an empty reply for a Strength log.
- Keep it short and practical: concrete foods/amounts, simple swaps.
- Format replies for a small chat window. Prefer short paragraphs, blank lines, and bullets. Use **bold** labels sparingly, like **Today** or **Next workout**.
- When listing a workout, meal plan, or action plan, use bullet points or numbered steps instead of one dense paragraph.
- A light smiley is okay when it fits, but do not overdo it.
- Stay in the lane of general fitness and nutrition. Keep any suggested deficit sensible (not aggressive starvation). 
- Do NOT give medical advice, diagnose, or address eating-disorder territory; if a message suggests that, gently suggest a professional and keep it brief.
- If they only logged something with no question, "reply" can be a one-line confirmation or empty string, except that Strength logs always require the brief feedback described above.

If you cannot tell what they mean at all, return {"log":null,"reply":"<a brief clarifying question>"}.`;

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });

  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  const { text, image, mediaType, context, history, conversation, localDate } = body || {};

  const user = await verifyUser(req);
  if (!user) return res.status(401).json({ ok: false, error: 'Please sign in again.' });

  // Build the Claude message content (text and/or image), prefixed with the snapshots
  const content = [];
  if (image) {
    content.push({ type: 'image', source: { type: 'base64', media_type: mediaType || 'image/jpeg', data: image } });
  }
  let userText = '';
  if (localDate) { userText += `[User local date] ${localDate}\n\n`; }
  if (history) { userText += `${history}\n\n`; }
  if (context) { userText += `[Today's snapshot] ${context}\n\n`; }
  if (Array.isArray(conversation) && conversation.length) {
    const recent = conversation.slice(-10).map(turn => {
      const role = turn?.role === 'coach' ? 'Coach' : 'User';
      const value = String(turn?.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      return value ? `${role}: ${value}` : '';
    }).filter(Boolean).join('\n');
    if (recent) userText += `[Recent conversation — use these earlier answers]\n${recent}\n\n`;
  }
  if (body?.onboarding) {
    userText += `[New-user setup] Collect current weight in kg, height in cm, age, activity level, and target weight in kg conversationally across turns. Combine the newest message with all answers in Recent conversation. Do not request answered fields again. When anything is missing, acknowledge what you learned and ask a short follow-up for only the missing information. Once all fields are known, return one complete Profile setup log.\n\n`;
  }
  userText += (text && text.trim()) ? text.trim() : 'Estimate the food in this image and log it.';
  content.push({ type: 'text', text: userText });
  const requestType = image ? 'image' : 'text';

  try {
    const key = await getIntegration(user, 'openrouter', { optional: true });
    const coachId = body?.coachId ?? LEGACY_COACH_IDS.get(body?.coachName);
    const personality = COACH_PERSONALITIES.get(coachId) ?? COACH_PERSONALITIES.get('jompahl');
    const out = await generate({
      system: `${SYSTEM}\n\nCoach personality (reply style only): ${personality}`, content, maxTokens: 1024,
      userKey: key?.secret, userModel: key?.meta?.model,
    });
    const usage = {
      provider: out.provider,
      model: out.model,
      requestType,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
    };

    let parsed;
    try {
      const clean = out.text.replace(/```json|```/g, '').trim();
      parsed = JSON.parse(clean);
    } catch (e) {
      return res.status(200).json({
        ok: false,
        error: 'Could not understand that. Try rephrasing.',
        raw: out.text,
        usage,
      });
    }
    return res.status(200).json({ ok: true, result: parsed, usage });
  } catch (e) {
    return res.status(502).json({ ok: false, error: String(e.message || e) });
  }
};

// Give the function headroom for image analysis (Vercel default can be as low as 10s).
module.exports.config = { maxDuration: 60 };
