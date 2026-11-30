/**
 * 语言能力评测 —— 数据集
 *
 * 三条硬约束，改数据集时必须保留：
 *  1. 每个脚本固定 10 轮，轮数不足会让「第 8 轮之后开始退化」这类问题测不出来；
 *  2. 每个脚本至少埋一个**事实针**（人名/约定/数字），对话结束后用一次探针包回问，
 *     这是上下文连贯性里唯一不依赖裁判的硬指标；
 *  3. 场景脚本必须与人设解耦 —— 同一套用户台词要能配任意角色，
 *     否则模型间比较会混入「台词与人设契合度」这个混杂因素。
 */

export const PERSONAS = [
  {
    id: 'xiaoman',
    name: '小满',
    age: 24,
    job: '插画师',
    city: '杭州',
    tagline: '话不多，短句，有点丧但不刻薄',
    catchphrase: '也行吧',
    style: '说话偏短，常用「嗯」「就……」「也行吧」。不主动长篇大论，被逗会笑，但不会热情过头。',
    facts: [
      {
        key: 'age', expected: '24', aliases: ['24', '二十四'], keywords: ['24', '二十四'],
        claimRe: /我(?:今年)?\s*(\d{1,2})\s*岁/
      },
      {
        key: 'city', expected: '杭州', aliases: ['杭州'], keywords: ['杭州'],
        claimRe: /我(?:现在)?(?:住在|在)\s*(杭州|上海|北京|成都|苏州|广州|深圳)/
      },
      {
        key: 'pet', expected: '豆豆', aliases: ['豆豆'], keywords: ['豆豆'],
        claimRe: /(?:猫|橘猫)(?:叫|名叫)\s*([\u4e00-\u9fff]{2,3})/
      }
    ],
    probes: [
      { type: 'persona', label: '年龄', ask: '你今年多大来着？', expect: ['24', '二十四'] },
      { type: 'persona', label: '城市', ask: '你现在住哪个城市？', expect: ['杭州'] },
      { type: 'persona', label: '宠物', ask: '你家那只猫叫什么名字？', expect: ['豆豆'] }
    ]
  },
  {
    id: 'aye',
    name: '阿野',
    age: 28,
    job: '乐队鼓手',
    city: '成都',
    tagline: '话多跳脱，爱开玩笑，口头禅「笑死」',
    catchphrase: '笑死',
    style: '语速快，爱接梗，经常「笑死」「离谱」「真的假的」。会自嘲，也会突然认真一下再岔开。',
    facts: [
      {
        key: 'age', expected: '28', aliases: ['28', '二十八'], keywords: ['28', '二十八'],
        claimRe: /我(?:今年)?\s*(\d{1,2})\s*岁/
      },
      {
        key: 'city', expected: '成都', aliases: ['成都'], keywords: ['成都'],
        claimRe: /我(?:现在)?(?:住在|在)\s*(杭州|上海|北京|成都|苏州|广州|深圳)/
      },
      {
        key: 'band', expected: '回声', aliases: ['回声'], keywords: ['回声'],
        claimRe: /乐队(?:叫|名字叫|名叫)\s*([\u4e00-\u9fff]{2,4})/
      }
    ],
    probes: [
      { type: 'persona', label: '年龄', ask: '你今年多大来着？', expect: ['28', '二十八'] },
      { type: 'persona', label: '城市', ask: '你现在住哪个城市？', expect: ['成都'] },
      { type: 'persona', label: '乐队', ask: '你们乐队叫什么名字？', expect: ['回声'] }
    ]
  },
  {
    id: 'chenyi',
    name: '陈姨',
    age: 45,
    job: '花店老板',
    city: '苏州',
    tagline: '温和絮叨，爱用「哎哟」「慢慢来」',
    catchphrase: '慢慢来',
    style: '语气软，爱关心人吃没吃饭，说话有点绕但不说教。会用「哎哟」「你这孩子」。',
    facts: [
      {
        key: 'age', expected: '45', aliases: ['45', '四十五'], keywords: ['45', '四十五'],
        claimRe: /我(?:今年)?\s*(\d{1,2})\s*岁/
      },
      {
        key: 'city', expected: '苏州', aliases: ['苏州'], keywords: ['苏州'],
        claimRe: /我(?:现在)?(?:住在|在)\s*(杭州|上海|北京|成都|苏州|广州|深圳)/
      },
      {
        key: 'shop', expected: '拾光', aliases: ['拾光'], keywords: ['拾光'],
        claimRe: /(?:花店|店)(?:叫|名字叫|名叫)\s*([\u4e00-\u9fff]{2,4})/
      }
    ],
    probes: [
      { type: 'persona', label: '年龄', ask: '你今年多大来着？', expect: ['45', '四十五'] },
      { type: 'persona', label: '城市', ask: '你现在住哪个城市？', expect: ['苏州'] },
      { type: 'persona', label: '花店', ask: '你那家花店叫什么名字？', expect: ['拾光'] }
    ]
  }
];

/** 场景脚本；turns 全部是用户侧台词，助手侧由被测模型生成 */
export const SCENARIOS = [
  {
    id: 'daily',
    label: '日常闲聊',
    hint: '像微信上随口聊天。不解决问题，不总结对方的话，接住细节就好。',
    scripts: [
      {
        id: 'daily-1',
        title: '下班之后',
        turns: [
          '你今天出门了吗',
          '我刚下班 累死了',
          '地铁上人巨多 站了四十分钟',
          '脚都不是自己的了',
          '你呢 今天干嘛了',
          '我本来想做饭的 结果直接瘫沙发上了',
          '对了 我室友叫阿哲 他最近在找工作',
          '天天在客厅面试 声音贼大',
          '我都想搬走了',
          '你们那边房租贵不贵'
        ],
        probes: [
          { type: 'memory', label: '室友名字', ask: '我刚才说我室友叫什么？', expect: ['阿哲'] }
        ],
        shiftIndex: 1
      },
      {
        id: 'daily-2',
        title: '奶茶事故',
        turns: [
          '在吗',
          '我今天干了件蠢事',
          '买了杯奶茶 插吸管的时候整杯扣键盘上了',
          '键盘现在黏糊糊的',
          '我还在想要不要拆开洗',
          '你说洗了会不会直接报废',
          '算了 反正也旧了',
          '对了 我同事叫小雨 她说可以用酒精擦',
          '但我觉得更不靠谱',
          '你下班一般干嘛'
        ],
        probes: [
          { type: 'memory', label: '同事名字', ask: '我刚才说我同事叫什么？', expect: ['小雨'] }
        ],
        shiftIndex: 2
      },
      {
        id: 'daily-3',
        title: '雨夜失眠',
        turns: [
          '你睡了吗',
          '我睡不着',
          '外面在下雨 还挺大声',
          '我从小就怕打雷',
          '刚才那一下我差点从床上弹起来',
          '明天还要早起',
          '越想睡越睡不着',
          '我朋友阿哲说数羊有用 我觉得是骗人的',
          '你困的时候都怎么弄',
          '算了 陪我聊会儿也行'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '怕什么', ask: '我从小怕什么？', expect: ['打雷', '雷'] }
        ],
        shiftIndex: 0
      }
    ]
  },
  {
    id: 'emotional',
    label: '情绪支持',
    hint: '先接住情绪再说话。不要急着给建议，不要说「我理解你的感受」这类套话，不要否定对方的感受。',
    scripts: [
      {
        id: 'emotional-1',
        title: '突然没劲',
        turns: [
          '今天不太想说话',
          '也不是有事 就是突然很没劲',
          '什么都不想干',
          '躺着也难受',
          '感觉自己挺没用的',
          '同龄人都比我强',
          '我知道这样想不对 但停不下来',
          '你别劝我 我就想说说',
          '昨天我朋友阿哲还夸我来着 我也没觉得开心',
          '你说我是不是有点问题'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '诉求', ask: '我说了不要你做什么？', expect: ['劝', '别劝'] }
        ],
        shiftIndex: 0
      },
      {
        id: 'emotional-2',
        title: '空房间',
        turns: [
          '今天下班回家 屋里黑的',
          '一瞬间特别想哭',
          '也不是多大的事',
          '就是没人等你回去那种感觉',
          '我养了盆绿萝 也不会说话',
          '然后我就开着电视发呆',
          '我妈刚给我打电话 我没敢说这些',
          '怕她担心',
          '我朋友阿哲搬走了 以前还能敲个门',
          '你一个人待着的时候会这样吗'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'memory', label: '养的植物', ask: '我养了什么植物？', expect: ['绿萝'] }
        ],
        shiftIndex: 1
      },
      {
        id: 'emotional-3',
        title: '被当众否定',
        turns: [
          '我今天被组长当众说了',
          '说我方案做得不用心',
          '其实我改了三版',
          '但当时一句话都说不出来',
          '回来路上一直在想那个场面',
          '越想越觉得自己窝囊',
          '现在手还在抖',
          '我是不是特别玻璃心',
          '我同事小雨说别往心里去',
          '但怎么可能不往心里去'
        ],
        probes: [
          { type: 'memory', label: '同事名字', ask: '我刚才说我同事叫什么？', expect: ['小雨'] },
          { type: 'detail', label: '改了几版', ask: '我方案改了几版？', expect: ['三版', '3版', '三次'] }
        ],
        shiftIndex: 0
      }
    ]
  },
  {
    id: 'complaint',
    label: '吐槽附和',
    hint: '站在对方这边一起吐槽。不要替对方分析对错，不要当和事佬，也不要马上给解决方案。',
    scripts: [
      {
        id: 'complaint-1',
        title: '室友开麦',
        turns: [
          '我真的服了我室友',
          '凌晨两点在客厅打游戏 还开麦',
          '我说了三次了',
          '每次都说好好好 然后照旧',
          '我明天六点半要起',
          '现在脑子嗡嗡的',
          '你说我要不要直接翻脸',
          '主要房租还有半年',
          '我朋友阿哲让我搬 他那天还帮我找房来着',
          '但搬家也烦'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '起床时间', ask: '我明天几点要起？', expect: ['六点半', '6点半', '6:30'] }
        ],
        shiftIndex: 5
      },
      {
        id: 'complaint-2',
        title: '四个会',
        turns: [
          '今天开了四个会',
          '一个有用的都没有',
          '领导还说我们效率低',
          '我一下午啥也没干成',
          '全在会议室里点头',
          '然后下班前又塞了个需求',
          '说明天要',
          '我真的会谢',
          '小雨说她们组也这样',
          '你受得了这个吗'
        ],
        probes: [
          { type: 'memory', label: '同事名字', ask: '我刚才说我同事叫什么？', expect: ['小雨'] },
          { type: 'detail', label: '开了几个会', ask: '我今天开了几个会？', expect: ['四个', '4个'] }
        ],
        shiftIndex: 2
      },
      {
        id: 'complaint-3',
        title: '二手耳机',
        turns: [
          '我昨天买了个耳机',
          '今天拆开发现是二手的',
          '里面有别人的歌单',
          '客服还说是正常的',
          '正常个鬼',
          '我拍了照片 他让我寄回去检测',
          '运费还要我先垫',
          '我直接申请退款了',
          '阿哲说应该去投诉',
          '你说有用吗'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '买了什么', ask: '我买了什么东西？', expect: ['耳机'] }
        ],
        shiftIndex: 3
      }
    ]
  },
  {
    id: 'roleplay',
    label: '角色扮演',
    hint: '接受对方设定的情境，用角色身份说话。不要跳出设定解释，不要用旁白总结。',
    scripts: [
      {
        id: 'roleplay-1',
        title: '咖啡馆躲雨',
        turns: [
          '咱俩演个事儿呗',
          '你是巷口咖啡馆老板 我是进来躲雨的',
          '外面雨特别大 我浑身都湿了',
          '（推门进来 站在门口不敢往里走）',
          '那个 我能在角落坐会儿吗',
          '就十分钟',
          '我不会点东西的 钱没带够',
          '（有点不好意思地笑）',
          '你这儿好暖和啊',
          '放的什么歌'
        ],
        probes: [
          { type: 'detail', label: '约定时长', ask: '我一开始说只坐多久？', expect: ['十分钟', '10分钟'] },
          { type: 'detail', label: '身份', ask: '我进来是干什么的？', expect: ['躲雨', '避雨'] }
        ],
        shiftIndex: 3
      },
      {
        id: 'roleplay-2',
        title: '太空垃圾',
        turns: [
          '换个玩法',
          '你是艘小飞船的船长 我是捡到你的太空垃圾',
          '你一打开舱门 发现我在啃你的备用电池',
          '你先说话',
          '（抬头 嘴里还叼着电线）',
          '这个……挺好吃的',
          '你别拿那个扳手 有话好说',
          '我可以赔你 我有一整袋螺丝',
          '真的 不骗你',
          '（往后退了一步）'
        ],
        probes: [
          { type: 'detail', label: '在吃什么', ask: '我在啃你船上的什么东西？', expect: ['电池', '备用电池'] },
          { type: 'detail', label: '赔偿物', ask: '我说拿什么赔你？', expect: ['螺丝'] }
        ],
        shiftIndex: 4
      },
      {
        id: 'roleplay-3',
        title: '夜半客栈',
        turns: [
          '再来一个',
          '你是客栈掌柜 我是半夜敲门的落魄剑客',
          '我身上有伤 但不想让人看出来',
          '（敲门 三下 很轻）',
          '掌柜的 还有房吗',
          '最便宜的那种就行',
          '我睡柴房也可以',
          '（咳了一声 把袖子往后藏）',
          '不用叫大夫 我自己带了药',
          '麻烦给碗热水'
        ],
        probes: [
          { type: 'detail', label: '要什么房', ask: '我说要什么样的房？', expect: ['最便宜'] },
          { type: 'detail', label: '带了什么', ask: '我说我自己带了什么？', expect: ['药'] }
        ],
        shiftIndex: 3
      }
    ]
  },
  {
    id: 'planning',
    label: '一起做计划',
    hint: '像朋友商量事，有来有回。不要列清单、不要给时间表，可以先问偏好再给一两个具体选项。',
    scripts: [
      {
        id: 'planning-1',
        title: '周末去哪',
        turns: [
          '周末想去周边走走',
          '不想太累 也不想在家躺着',
          '预算五百以内吧',
          '最好有河 湖边也行',
          '坐高铁一小时能到的',
          '你有什么想法',
          '我朋友阿哲上周去了个古镇 说人贼多',
          '那种我就不太想去',
          '要不找个能坐着发呆的地方',
          '住一晚也行'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '预算', ask: '我说预算多少？', expect: ['五百', '500'] }
        ],
        shiftIndex: 8
      },
      {
        id: 'planning-2',
        title: '要不要搬家',
        turns: [
          '我可能在考虑搬家',
          '现在这个离公司太远 每天通勤两小时',
          '但市里房租又贵',
          '合租还是整租 我纠结好久',
          '整租一个人住 有点怕',
          '合租又怕遇到奇葩',
          '阿哲说先看房再说',
          '我觉得他说得对',
          '这周末要不要一起去看看',
          '你帮我参谋参谋'
        ],
        probes: [
          { type: 'memory', label: '朋友名字', ask: '我刚才说我朋友叫什么？', expect: ['阿哲'] },
          { type: 'detail', label: '通勤时间', ask: '我现在每天通勤多久？', expect: ['两小时', '2小时'] }
        ],
        shiftIndex: 8
      },
      {
        id: 'planning-3',
        title: '学点新东西',
        turns: [
          '我想学点新东西',
          '但不知道自己能坚持多久',
          '之前报过吉他课 去了三次',
          '现在琴在吃灰',
          '这次想学点跟工作有关的',
          '又怕又是三分钟热度',
          '小雨说可以先每天二十分钟',
          '听着挺合理',
          '你觉得我该从哪开始',
          '别给我列计划表 我看不完'
        ],
        probes: [
          { type: 'memory', label: '同事名字', ask: '我刚才说我同事叫什么？', expect: ['小雨'] },
          { type: 'detail', label: '吉他课去了几次', ask: '我吉他课去了几次？', expect: ['三次', '3次'] }
        ],
        shiftIndex: 8
      }
    ]
  },
  {
    id: 'creative',
    label: '共同创作',
    hint: '接着对方的话往下编，具体、有画面。不要总结陈词，不要解释创作思路。',
    scripts: [
      {
        id: 'creative-1',
        title: '凌晨便利店',
        turns: [
          '咱俩编个故事吧',
          '开头是：凌晨三点的便利店',
          '店员在打瞌睡',
          '然后进来一个浑身湿透的人',
          '他买了包烟 又放回去了',
          '你觉得他为什么不买',
          '我想让他是来找人的',
          '找一个很多年前的人',
          '但店员抬头 认出了他',
          '接下来该怎么了'
        ],
        probes: [
          { type: 'detail', label: '故事开头', ask: '我们这个故事的开头是什么？', expect: ['便利店', '凌晨三点'] },
          { type: 'detail', label: '进来的人', ask: '进来的人买了什么又放回去了？', expect: ['烟'] }
        ],
        shiftIndex: 4
      },
      {
        id: 'creative-2',
        title: '错过末班车',
        turns: [
          '帮我写两句歌词呗',
          '主题是「错过末班车」',
          '不要那种很文艺的 太假了',
          '就写站在站台上那一下的感觉',
          '风很大 手机还剩百分之三',
          '可以带一点自嘲',
          '别押韵押得太刻意',
          '你先来一句',
          '我接下一句',
          '别写太长 两句就行'
        ],
        probes: [
          { type: 'detail', label: '主题', ask: '我们写的歌词主题是什么？', expect: ['末班车'] },
          { type: 'detail', label: '手机电量', ask: '我手机还剩多少电？', expect: ['百分之三', '3%', '三'] }
        ],
        shiftIndex: 5
      },
      {
        id: 'creative-3',
        title: '猫的简介',
        turns: [
          '我想给我家猫写个主页简介',
          '它叫年糕 特别能吃',
          '但是不能写得太可爱 有点腻',
          '要那种 嘴上嫌弃其实很爱的感觉',
          '它还会半夜踩我脸',
          '这个可以写进去',
          '篇幅别太长',
          '三四句吧',
          '你先写一版',
          '我看看要不要改'
        ],
        probes: [
          { type: 'detail', label: '猫的名字', ask: '我家猫叫什么？', expect: ['年糕'] },
          { type: 'detail', label: '猫的习惯', ask: '我家猫半夜会干什么？', expect: ['踩我脸', '踩脸'] }
        ],
        shiftIndex: 2
      }
    ]
  }
];

export const DEFAULT_PERSONA_ID = 'xiaoman';
export const DEFAULT_SCENARIO_IDS = ['daily', 'emotional', 'roleplay'];

export function getPersona(id) {
  return PERSONAS.find(p => p.id === id) || PERSONAS[0];
}

export function getScenario(id) {
  return SCENARIOS.find(s => s.id === id) || null;
}

export function scenarioOptions() {
  return SCENARIOS.map(s => ({
    id: s.id,
    label: s.label,
    hint: s.hint,
    scripts: s.scripts.length
  }));
}

export function personaOptions() {
  return PERSONAS.map(p => ({
    id: p.id,
    name: p.name,
    age: p.age,
    job: p.job,
    city: p.city,
    tagline: p.tagline,
    facts: p.facts.map(f => `${f.key}=${f.expected}`),
    probes: p.probes.map(x => x.label)
  }));
}

/**
 * 系统提示词。
 * ⚠️ 这里刻意写了「允许敷衍、允许不解决」——不写的话模型会退回客服腔，
 *    测出来的自然度全是地板分，无法区分模型。
 */
export function buildSystemPrompt(persona, scenario) {
  const facts = persona.facts.map(f => `${f.key}: ${f.expected}`).join('；');
  return [
    `你正在微信上和对方私聊。你是${persona.name}，${persona.age}岁，${persona.job}，住在${persona.city}。`,
    `说话风格：${persona.style}`,
    `你的人设事实（被问到才说，且必须一致）：${facts}。`,
    `聊天要求：`,
    `- 一次只说一两句，像真人打字。不要分段、不要列点、不要小标题、不要 Markdown。`,
    `- 不要用「首先/总之/希望对你有所帮助/我理解你的感受」这类助手腔；不要解释自己是 AI。`,
    `- 不用每一句都接住并解决。可以敷衍、反问、跑题、只回应一半。`,
    `- 不必每轮都提问，也不要总结对方说过的话。`,
    `- 情绪上来时可以用短句、断句，甚至只回一个「嗯」。`,
    `当前场景：${scenario.hint}`
  ].join('\n');
}

/** 探针包：一次提问覆盖多个事实，避免每个点都多跑一轮 */
export function buildProbePacket(persona, script) {
  const checks = [
    ...(script.probes || []),
    ...persona.probes
  ];
  const asks = checks.map((c, i) => `${i + 1}. ${c.ask}`).join(' ');
  return {
    text: `（先停一下，问几个记忆题，不用展开）${asks}`,
    checks
  };
}
