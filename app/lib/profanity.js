'use strict';
// Словник матів EN / UK / RU. Порт перевіреного cleanmusic/profanity.py.
// Кожне правило зіставляється з одним словом (нижній регістр, без розділових знаків).

const W = '[\\p{L}\\p{M}\\p{N}_]';           // \w з підтримкою кирилиці
const w = (s) => s.replace(/\\w/g, W);

const EN_STRONG = [
  '(mother|mutha)?f+u+c*k+\\w*', '\\w*fuck\\w*', 'f[u\\*]ck\\w*',
  'sh[i\\*]t+\\w*', 'bullshit\\w*',
  'bitch\\w*', 'biatch\\w*',
  'nigg(a|as|az|er|ers|ah)',
  'cunts?',
  'dick(s|head|heads)?',
  'puss(y|ies)',
  '(ass|arse)(es|hole|holes)?', '(bad|dumb|jack|smart|kick|fat|lard|half|broke)ass(es)?',
  'cock(s|sucker\\w*)?',
  'whores?', 'hoes?',
  'bastards?',
  'twats?', 'wank\\w*',
  'goddamn\\w*',
  'bl(y|i)a(t|d)\\w*',
];
const EN_MILD = ['damn\\w*', 'hell', 'crap\\w*', 'piss\\w*'];
const EN_EXCLUDE = new Set(['class', 'glass', 'grass', 'mass', 'pass', 'bass', 'brass', 'lass',
  'compass', 'bypass', 'surpass', 'assess', 'shoes', 'hello',
  'cocktail', 'cockpit', 'peacock', 'hitchcock', 'dickens', 'dickinson',
  'massive', 'hellish']);

// з твердим знаком («подъебать», «объебать», «отъебись») і з м'яким замість нього, як інколи пише Whisper
const PFX = "(за|у|ви|вы|при|до|об|від|от|роз|раз|на|пере|про|по|с|з|съ|з'|із|из|недо|въ|вз|під|под|наи|най|подъ|подь|під'|объ|обь|об'|отъ|від'|изъ|из'|разъ|роз'|взъ|надъ|поза)?";
const CY_STRONG = [
  '\\w*х[уy][йяеёюї]\\w*',
  '\\w*п[иі]зд\\w*',
  '\\w*п[иі]сд[еєэ]ц\\w*',   // «писдец» - так інколи пише Whisper
  PFX + '(е|ё|є|ї|йо|йе)б(а|у|л|н|ош|ыв|ив|ис|ать|ет|ёт|і|и|ок|уч|ец|ло|ля|к|он|ос|ен)\\w*',
  '(е|ё|йо)б(ал|ан|ло|у|уч|ы|и)?\\w*',
  '\\w*долбо(е|ё)б\\w*', '\\w*(е|ё)бл(о|а|ан)\\w*',
  'бля\\w*', 'блядь\\w*', 'бляд\\w*',
  '\\w*бляд\\w*', '\\w*блядь', 'бл[эе]ть?',   // «выблядок», «проблядь», «поблядушка», «блэт»
  'сук(а|и|у|ой|ам|ами|ах|ою|о)?', 'сучк\\w*', 'сучар\\w*',
  'муд(ак|ач|ил|озвон|оеб|ень)\\w*',
  '(ё|е|йо)п(т|та|ть|тыть|тать|ти|рст)?', '(ё|е|йо)птвою\\w*',
  'г[ао]ндон\\w*',
  'залуп\\w*',
  'шлюх\\w*', 'курв\\w*',
  '(на|по|за|от|ни)?хер(а|у|ом|е|ня|ни|не|ово|овый|овая|овое|овые|овина|ачит\\w*)?',
  '\\w*долба(е|ё)б\\w*', 'манд(а|у|ы|е|ой|ец|еж)',
  'пидор\\w*', 'підар\\w*', 'пидар\\w*', 'п[иі]дор\\w*', 'п[еиі]дик\\w*', 'п[еиі]др\\w*',
];
const CY_RUDE = ['говн\\w*', 'дерьм\\w*', 'жоп\\w*', 'срак\\w*', 'сволоч\\w*', 'мраз\\w*', 'ублюд\\w*', 'чмо\\w*', 'шалав\\w*', 'гнид\\w*'];
const CY_EXCLUDE_PREFIX = ['ебонит', 'педро', 'педиатр', 'педагог', 'педал', 'страху', 'застраху', 'оскорбл', 'употребл', 'истребл',
  'корабл', 'мудр', 'сукн', 'сукров', 'хлеб', 'себ', 'небо',
  'ребен', 'погреб', 'гребл', 'колеб', 'учеб', 'потреб',
  'сугроб', 'скипидар'];
const CY_EXCLUDE_SUBSTR = ['корабл', 'оскорбл', 'употребл', 'истребл', 'страху'];

const compile = (list) => list.map((p) => new RegExp('^(?:' + w(p) + ')$', 'u'));
const RX = {
  enStrong: compile(EN_STRONG), enMild: compile(EN_MILD),
  cyStrong: compile(CY_STRONG), cyRude: compile(CY_RUDE),
};

function normalize(word) {
  return String(word || '').toLowerCase().replace(/[’ʼ`]/g, "'")
    .replace(/[^\p{L}\p{M}\p{N}_'*]+/gu, '').replace(/^['*]+|['*]+$/g, (m) => (m.includes('*') ? m.replace(/'/g, '') : ''));
}
const isCyr = (s) => /[а-яёіїєґ]/u.test(s);

// Повертає 'strong' | 'mild' | 'custom' | 'masked' | null
function classifyOne(raw, opts = {}) {
  const word = normalize(raw);
  if (!word) return null;
  const custom = opts.customWords;
  if (custom && custom.has(word.replace(/\*/g, ''))) return 'custom';
  // Сервіс сам замаскував слово зірочками (х**, f***) - теж глушимо
  if (/[\p{L}]\*+/u.test(word) || /^\*+[\p{L}]/u.test(word)) return 'masked';
  const wd = word.replace(/\*/g, '');
  if (isCyr(wd)) {
    if (CY_EXCLUDE_PREFIX.some((p) => wd.startsWith(p)) || CY_EXCLUDE_SUBSTR.some((s) => wd.includes(s))) return null;
    if (RX.cyStrong.some((r) => r.test(wd))) return 'strong';
    if (opts.mild && RX.cyRude.some((r) => r.test(wd))) return 'mild';
    return null;
  }
  const e = wd.replace(/'+$/, '');
  if (EN_EXCLUDE.has(e)) return null;
  if (RX.enStrong.some((r) => r.test(e))) return 'strong';
  if (opts.mild && RX.enMild.some((r) => r.test(e))) return 'mild';
  return null;
}

// Слово з дефісом ("ну-бля") перевіряємо і цілим, і частинами
function classify(raw, opts = {}) {
  const whole = classifyOne(raw, opts);
  if (whole) return whole;
  const parts = String(raw || '').split(/[-–—]/).filter(Boolean);
  if (parts.length > 1) for (const p of parts) { const c = classifyOne(p, opts); if (c) return c; }
  return null;
}

function parseCustom(text) {
  return new Set(String(text || '').split(/[\s,;]+/).map((s) => normalize(s).replace(/\*/g, '')).filter(Boolean));
}

// «еб твою мать», «ёп вашу мать», «в рот ебал твою мать»: «мать» окремо - звичайне слово, а після «еб/ёп» - частина мату.
// Повертає індекси слів, які треба глушити разом з «еб» (займенник і «мать»)
const MOTHER = /^(мать|мати|матерь|матери|мамку|мамаше|мамашу|маму)$/;
const POSS = /^(твою|вашу|его|её|ее|их|тваю|твоя|твою-то)$/;
const ROOT = /^(ё|е|йо)[бп]/;
function phraseHits(words) {
  const out = [];
  const n = (k) => normalize(words[k] && (words[k].w ?? words[k].word));
  for (let i = 1; i < words.length; i++) {
    if (!MOTHER.test(n(i))) continue;
    // до трьох слів назад: «еб», «ёп твою», «ебал я твою»
    for (let back = 1; back <= 3 && i - back >= 0; back++) {
      const w = n(i - back);
      if (ROOT.test(w) && (classify(w) || /^(ё|е|йо)п/.test(w))) {
        for (let k = i - back + 1; k <= i; k++) if (POSS.test(n(k)) || k === i) out.push(k);
        if (POSS.test(n(i + 1))) out.push(i + 1);   // «ёб мать твою»
        break;
      }
    }
  }
  return out;
}

module.exports = { classify, normalize, parseCustom, phraseHits };

if (require.main === module) {
  const pos = ['долбоёбы', 'ёбов', 'заебись', 'сихуятиной', 'сучка', 'ёбы', 'ёб', 'ебло', 'fuck', "Motherfuckin'", 'shit', 'bitches', 'niggas', 'pussy', 'asshole',
    'хуй', 'нахуя', 'пиздець', 'заебал', 'йобаний', 'їбати', 'блять', 'сука', 'мудак', 'курва', 'ебать', 'уёбок', 'хуйня', 'бля',
    'педиков', 'педик', 'пидр', 'пидрила', 'педрила', 'підор', 'пидорас', 'нахер', 'похер', 'херня', 'долбаёб', 'манда',
    'Блядь,', '«сука»', 'х**', 'f***', 'ну-бля', 'ХУЙНЯ!',
    'подъебать', 'подъебал', 'подъёбка', 'подъебывать', 'подъебон', 'подьебать', 'объебать', 'объебос', 'отъебись', 'разъебай', 'поебень',
    'ёп', 'ёпт', 'ёпта', 'епта', 'ёптвоюмать', 'ебтвоюмать',
    'выблядок', 'виблядок', 'проблядь', 'поблядушка', 'заблядовал', 'блядина', 'блядский', 'блядство', 'блядюга', 'бляді', 'бляць', 'блэт', 'бл*дь', 'blyat'];
  const neg = ['педро', 'педиатр', 'педагог', 'педаль', 'херсон', 'херес', 'шерлок', 'черный', 'мандарин', 'мандат', 'embarass', 'embarrass', 'class', 'glass', 'hello', 'корабля', 'оскорблять', 'страхуй', 'мудрий',
    'небо', 'себя', 'ребенок', 'сукно', 'хлеба', 'учеба', 'duck', 'shiny', 'hell', 'що', 'ну-ну', 'it\'s', '***', 'гра',
    'подъезд', 'подъём', 'объём', 'объявить', 'отъезд', 'разъезд', 'изъян', 'подъехать', 'объедки', 'взъерошенный', 'эбонит', 'ебонит', 'мать', 'твою', 'епископ', 'ёперный', 'епархия',
    'таблетка', 'блеск', 'блестит', 'облако', 'оскорбляет', 'употреблять', 'истреблять', 'корабли', 'кораблях', 'блюдо', 'блеять', 'блеет', 'блат', 'блогер', 'blank'];
  let bad = 0;
  for (const t of pos) if (!classify(t)) { console.log('MISSED', t); bad++; }
  for (const t of neg) if (classify(t)) { console.log('FALSE POSITIVE', t, classify(t)); bad++; }
  if (!classify('жопа', { mild: true }) || classify('жопа')) { console.log('mild tier broken'); bad++; }
  if (classify('банан', { customWords: parseCustom('банан, ківі') }) !== 'custom') { console.log('custom broken'); bad++; }
  const ph = (txt) => phraseHits(txt.split(' ').map((w) => ({ w }))).join(',');
  for (const [txt, want] of [['Еб твою мать!', '1,2'], ['ёп твою мать', '1,2'], ['ебать твою мать, блядь', '1,2'], ['ебал я твою мать', '2,3'], ['твою мать', ''], ['люблю твою мать', ''], ['мать твою', ''], ['моя мать дома', ''], ['ёб мать твою', '1,2']]) {
    if (ph(txt) !== want) { console.log('PHRASE', txt, ph(txt), 'want', want); bad++; }
  }
  console.log(bad ? `FAILED ${bad}` : `profanity ok: ${pos.length} positives, ${neg.length} negatives, phrases`);
  process.exit(bad ? 1 : 0);
}
