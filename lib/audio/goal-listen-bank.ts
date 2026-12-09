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
    rate: 1;
    maxPlays: 2;
    transcript: 'after_answer';
  }>;
}>;

function entry(id: GoalListenBankId, lang: GoalListenLocale, sha256: string, lines: Dialogue): GoalListenBankEntry {
  for (const line of lines) Object.freeze(line);
  return Object.freeze({
    id,
    sha256,
    audio: Object.freeze({ lang, lines: Object.freeze(lines), rate: 1, maxPlays: 2, transcript: 'after_answer' }),
  });
}

// Fictional speech only. Question, key and rubric are authored independently.
// Each digest pins the UTF-8 bytes of canonical(audio), including speaker and playback settings.
export const goalListenBank = Object.freeze([
  entry('de-bakery-v1', 'de-DE', '29d0457924269c6f4d7bdb7521e85e3ca63e8726eca5816fe4621d04955c2f61', [
    { speaker: 'a', text: 'Guten Morgen! Haben Sie noch Vollkornbrötchen?' },
    { speaker: 'b', text: 'Ja, wir haben noch zwei.' },
    { speaker: 'a', text: 'Dann nehme ich beide. Kann ich mit Karte zahlen?' },
    { speaker: 'b', text: 'Ja, das geht.' },
  ]),
  entry('de-bus-stop-v1', 'de-DE', 'ea3e0f82e1ae0a1766f7e00453427f295bdb17292b1c64c1efe3a93dda74c231', [
    { speaker: 'a', text: 'Entschuldigung, fährt dieser Bus zum Bahnhof?' },
    { speaker: 'b', text: 'Nein, zum Bahnhof fährt die Linie zwölf.' },
    { speaker: 'a', text: 'Wo hält die Linie zwölf?' },
    { speaker: 'b', text: 'Gleich gegenüber, vor der Apotheke.' },
  ]),
  entry('zh-cafe-v1', 'zh-CN', '83771cd87c53037abcecfabbdd9be66d27c8463ab966052a2c6cd4e600e27b13', [
    { speaker: 'a', text: '你好，我想要一杯热茶。' },
    { speaker: 'b', text: '好的。您在这儿喝，还是带走？' },
    { speaker: 'a', text: '在这儿喝。请问洗手间在哪儿？' },
    { speaker: 'b', text: '就在楼梯旁边。' },
  ]),
  entry('zh-library-v1', 'zh-CN', 'd67ccbc79dbeaf205d5aa95da1df448a7b642f30097221cc784600590cd975a0', [
    { speaker: 'a', text: '请问，这本书可以借多久？' },
    { speaker: 'b', text: '可以借两个星期。' },
    { speaker: 'a', text: '周日可以来还书吗？' },
    { speaker: 'b', text: '可以，我们周日下午五点关门。' },
  ]),
]);
