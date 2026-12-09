export type GoalListenLocale = 'de-DE' | 'zh-CN';
export type GoalListenBankId =
  | 'de-bakery-v1'
  | 'de-bus-stop-v1'
  | 'zh-cafe-v1'
  | 'zh-library-v1';

type DialogueLine<S extends 'a' | 'b'> = Readonly<{ speaker: S; text: string }>;
type Dialogue = readonly [DialogueLine<'a'>, DialogueLine<'b'>, DialogueLine<'a'>, DialogueLine<'b'>];

export type GoalListenBankEntry = Readonly<{
  id: GoalListenBankId;
  sha256: string;
  audio: Readonly<{
    lang: GoalListenLocale;
    lines: Dialogue;
    rate: 0.8 | 0.9;
    maxPlays: 2;
    transcript: 'after_answer';
  }>;
}>;

function entry(id: GoalListenBankId, lang: GoalListenLocale, rate: GoalListenBankEntry['audio']['rate'],
  sha256: string, lines: Dialogue): GoalListenBankEntry {
  for (const line of lines) Object.freeze(line);
  return Object.freeze({
    id,
    sha256,
    audio: Object.freeze({ lang, lines: Object.freeze(lines), rate, maxPlays: 2, transcript: 'after_answer' }),
  });
}

// Fictional speech only. Question, key and rubric are authored independently.
// Each digest pins the UTF-8 bytes of canonical(audio), including speaker and playback settings.
export const goalListenBank = Object.freeze([
  entry('de-bakery-v1', 'de-DE', 0.8, 'ad1dd0d17ff2f94a02771ea29c70bc6ad5a4195f398fb04bf341693c6faf4514', [
    { speaker: 'a', text: 'Guten Morgen! Haben Sie noch Vollkornbrötchen?' },
    { speaker: 'b', text: 'Ja, wir haben noch zwei.' },
    { speaker: 'a', text: 'Ich nehme beide. Kann ich mit Karte zahlen?' },
    { speaker: 'b', text: 'Ja, das geht.' },
  ]),
  entry('de-bus-stop-v1', 'de-DE', 0.9, '19bfc2d7b6f092a76347250d4d9b9dd7a64e7730bd91caf5d2d2078a8dfcff06', [
    { speaker: 'a', text: 'Entschuldigung, fährt dieser Bus zum Bahnhof?' },
    { speaker: 'b', text: 'Nein, zum Bahnhof fährt die Linie zwölf.' },
    { speaker: 'a', text: 'Wo hält die Linie zwölf?' },
    { speaker: 'b', text: 'Gleich gegenüber, vor der Apotheke.' },
  ]),
  entry('zh-cafe-v1', 'zh-CN', 0.8, '9d5201de4785467f073708b50754ff83e9457eed598cbf6a35d8c0c8c64ebf6d', [
    { speaker: 'a', text: '你好，我想要一杯热茶。' },
    { speaker: 'b', text: '好的。您在这儿喝，还是带走？' },
    { speaker: 'a', text: '在这儿喝。请问洗手间在哪儿？' },
    { speaker: 'b', text: '就在楼梯旁边。' },
  ]),
  entry('zh-library-v1', 'zh-CN', 0.9, '82d8e1f48e838e2d06146c9c26051c0d3543d480a0fb42ab0ae154e45f9b3fb6', [
    { speaker: 'a', text: '请问，这本书可以借多久？' },
    { speaker: 'b', text: '可以借两个星期。' },
    { speaker: 'a', text: '周日可以来还书吗？' },
    { speaker: 'b', text: '可以，我们周日下午五点关门。' },
  ]),
]);
