import { describe, it, expect } from 'vitest';
import { normalizeText, processSpecialText, isNoTranslationText, isPureCodeText, isPascalCaseCommand, isVariableRefText, isIdTokenText, isNotetagLineText, isControlSequenceLineText, isCallExpressionCodeText, isUntranslatableShape, isResourcePathText, isColonNumberCodeText, isCommandSequenceText, isHexColorText, isPureSymbolText, isFilenameText, isCamelCaseCommand, isQuoteFragmentText, isCodeCommentText, isCodeExpressionText, isPluginRequirementText, isShaderCodeText, isPluginDiagnosticText, isCssDeclarationText } from '../../../src/domain/text/special.js';

describe('special text', () => {
  it('normalizes NFC and removes zero-width', () => {
    const t = 'a\u200Bb';
    expect(normalizeText(t)).toBe('ab');
  });
  it('skips empty', () => {
    const r = processSpecialText('   ');
    expect(r.skipped).toBe(true);
  });
});

describe('isNoTranslationText patterns', () => {
  const included = [
    '42', '0', '00123', '+7', '-3', // 纯整数（含正负号、前导零）
    '3.14', '.5', '5.', '-0.001', // 小数
    '1,234', '1,234,567.89', '-1,234.5', // 千分位
    '50%', '12.5%', '12.5 %', '-1,234.5%', // 百分比
    '1-2-3', '001-02', '1.2.3', '1_000_000', '1/2', // 纯数字编号串
    '2024-01-15', '12/31/2024', // 全数字日期
    '65,145,65,0.75', '28,107,174,0.5', '2, 2', '0, 1, 2', '12,34', '1,23,456', // 数字元组（含不规范千分位形态）
    ' 42 ', '４２', '１，２３４', // 首尾空白、全角数字/逗号
  ];
  it.each(included)('includes %j', (t) => {
    expect(isNoTranslationText(t)).toBe(true);
  });

  const excluded = [
    'A1', 'ABC-123', '1e5', 'v1.2.3', 'No.5', '第3章', // 含字母
    '¥100', '$5', // 货币符号
    '2024年1月1日', 'Jan 1, 2024', // 文字日期
    '1 000', // 空格千分位
    '50% off', '3.5 stars', 'hello world', // 数字+文字的正常文本
    '1-', '.', '%', '+', '1..2', '', '   ', // 畸形/空
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isNoTranslationText(t)).toBe(false);
  });
});

describe('processSpecialText no-translation skip', () => {
  it('skips pure numbers with reason no-translation', () => {
    const r = processSpecialText('1,234');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('no-translation');
  });

  it('does not skip normal text', () => {
    const r = processSpecialText('hello world');
    expect(r.skipped).toBe(false);
  });
});

describe('isPureCodeText', () => {
  const included = [
    '```js\nconst x = 1;\n```', // 围栏代码块
    'const x = 1;', 'function foo() {}', 'return x;',
    'if (x > 0) { go(); }', 'x => y', 'player.x = 1;',
    'Add-Type -TypeDefinition @', 'box,48,48,0,0',
  ];
  it.each(included)('includes %j', (t) => {
    expect(isPureCodeText(t)).toBe(true);
  });

  const excluded = [
    'return the sword', 'Please return the sword to me.',
    'return to me', '{name} says hello',
    'Hello world, this is a normal sentence.',
    'Hello, world 42', 'Well-Known Facts',
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isPureCodeText(t)).toBe(false);
  });
});

describe('isPascalCaseCommand', () => {
  const included = ['GoTo', 'PlaySE', 'ShowMessage', 'USEItem'];
  it.each(included)('includes %j', (t) => {
    expect(isPascalCaseCommand(t)).toBe(true);
  });

  const excluded = ['Hello', 'OK', 'USE_ITEM', 'hello', 'Ab1', 'Show Message', 'A1b'];
  it.each(excluded)('excludes %j', (t) => {
    expect(isPascalCaseCommand(t)).toBe(false);
  });
});

describe('isCommandSequenceText', () => {
  const included = ['TransitionHistory saveMapPos', 'MapControls clearGui', 'SmartPath -1 Wait', 'UnlockClass 1 17', 'Quest SetStep 7 3', 'AddPerkPoints 1 1', 'WorldMap CloseNodeWindow', 'SmartPath -1 Auto_Cancel'];
  it.each(included)('includes %j', (t) => {
    expect(isCommandSequenceText(t)).toBe(true);
  });

  const excluded = ['Thank You', 'Save Game', 'Hello World.', 'iPhone Settings', 'New Game Plus', 'Main Menu', 'The Quick Brown Fox', 'You have received a new quest', 'Show Message', 'MOUSE ICON 48'];
  it.each(excluded)('excludes %j', (t) => {
    expect(isCommandSequenceText(t)).toBe(false);
  });
});

describe('isNotetagLineText', () => {
  const included = ['<item rarity: 2>', '<Replace Guard: 853>', '<Instant Cast>', '<Twohanded>', '\\#<Twohanded>', '<Item 180 Buy Price: 5>', '<Column 1 Variables: 2>\\#<Column 2 Variables: 166>\\#<mainbust: "Ruksana3_1">', '<oppai: 1 : 16 : -26 : 18 : -32 : 1>\\#<Column 1 Variables: 10>', '<Replace Guard: 853>\\#<oppai: 1 : 16 : -26 : 18 : -32 : 1>'];
  it.each(included)('includes %j', (t) => {
    expect(isNotetagLineText(t)).toBe(true);
  });

  const excluded = ['<b>Bold text</b>', '<Hello> world', 'Hello <b>there</b>', '<Long sentence with many many words in it and more words here yes indeed>', '<greeting>Hello there friend</greeting>\\#<next>', ''];
  it.each(excluded)('excludes %j', (t) => {
    expect(isNotetagLineText(t)).toBe(false);
  });
});

describe('isControlSequenceLineText', () => {
  const included = ['\\N[1]...', '\\C[2]', '\\V[5].', '\\{', '\\\\'];
  it.each(included)('includes %j', (t) => {
    expect(isControlSequenceLineText(t)).toBe(true);
  });

  const excluded = ['\\N[1]Hello', '\\C[2]Party time', 'Hello\\N[1]', ''];
  it.each(excluded)('excludes %j', (t) => {
    expect(isControlSequenceLineText(t)).toBe(false);
  });
});

describe('isCallExpressionCodeText', () => {
  const included = ['$gameTemp.reserveCommonEvent(702)', '$gameSwitches.setValue(310,false)', '$gameScreen.erasePicture(40)', 'showMessage()'];
  it.each(included)('includes %j', (t) => {
    expect(isCallExpressionCodeText(t)).toBe(true);
  });

  const excluded = ['Hello (world)', 'Hello World', 'Run to the store (open late)', ''];
  it.each(excluded)('excludes %j', (t) => {
    expect(isCallExpressionCodeText(t)).toBe(false);
  });
});

describe('isUntranslatableShape', () => {
  const included = ['GGGGGRRRAAAAHHH!!!', 'Test!Test!Test!Test!', 'SmartPath -1 Auto_Cancel', '12345', '!!!'];
  it.each(included)('includes %j', (t) => {
    expect(isUntranslatableShape(t)).toBe(true);
  });

  const excluded = [
    'Hello World',
    'You see her crying tears of joy as she reaches her third victory in a row tonight',
    'The store doubles as the official campus bookstore and a daily goods shop',
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isUntranslatableShape(t)).toBe(false);
  });
});

describe('isVariableRefText', () => {
  const included = [
    '$gameVariables.value', '$gameSwitches.value', '$gameParty.deadMembers', '$EV029', '$gameMap.mapId',
    '248 || $gameMap.mapId', '=== 0 || $gameSystem.playtime', '4 || !$gameSwitches.value',
  ];
  it.each(included)('includes %j', (t) => {
    expect(isVariableRefText(t)).toBe(true);
  });

  const excluded = [
    '$5', 'Price is $5', 'Costs $abc & $def dollars', 'HP $x > 10',
    'Hello world', 'Oakshire', '',
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isVariableRefText(t)).toBe(false);
  });
});

describe('isIdTokenText', () => {
  const included = [
    'EV001', 'EV002', 'fog4', 'fog12', 'COVID19', '1080p', 'item_001', 'map_2',
    'welcome_to_adorevia', '2e2e3761362c612h313530262568252868',
    'use_item', 'add_enemy', '_cw', 'MOUSE ICON 1516', 'MOUSE ICON 48',
    'EV096 - Garret', 'EV002-Caramelo', 'EV040-Succ st11', 'EV047 boss',
    'GAL+ YOakshireRebuildCloseup06', 'HO_fairy-default', 'HO_ghost-red-black',
    'MTool_Meta_DO_NOT_REMOVE {"meta":1}',
    '--KATSISACTIVATED---', '---Emekrsrestglobal---', 'Treasure map 1#', 'Weapons 2#',
  ];
  it.each(included)('includes %j', (t) => {
    expect(isIdTokenText(t)).toBe(true);
  });

  const excluded = [
    'Oakshire', 'Add', 'Lie', 'R2D2', 'C3PO', 'Ab1', 'A1b',
    'RS_Credits epilogue card', 'Hello', '42', '',
    'abcdefghijklmnopqr12', 'abcdefghijklmnop', 'LEVEL 5', 'MOUSE NAME Father',
    'EV001 is ready!', 'GALAXY Quest', 'HO scale',
  ];
  it.each(excluded)('excludes %j', (t) => {
    expect(isIdTokenText(t)).toBe(false);
  });
});

describe('processSpecialText skip reasons', () => {
  it('skips pure code with reason code', () => {
    const r = processSpecialText('const x = 1;');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('code');
  });

  it('skips cmdlet and arg-list with reason code', () => {
    expect(processSpecialText('Add-Type -TypeDefinition @')).toMatchObject({ skipped: true, reason: 'code' });
    expect(processSpecialText('box,48,48,0,0')).toMatchObject({ skipped: true, reason: 'code' });
  });

  it('skips snake keys and long tokens with reason id', () => {
    expect(processSpecialText('welcome_to_adorevia')).toMatchObject({ skipped: true, reason: 'id' });
    expect(processSpecialText('2e2e3761362c612h313530262568252868')).toMatchObject({ skipped: true, reason: 'id' });
  });

  it('skips variable refs with reason code', () => {
    const r = processSpecialText('$gameVariables.value');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('code');
  });

  it('skips id tokens with reason id', () => {
    const r = processSpecialText('EV001');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('id');
  });

  it('skips PascalCase command with reason command', () => {
    const r = processSpecialText('GoTo');
    expect(r.skipped).toBe(true);
    expect(r.reason).toBe('command');
  });

  it('does not skip single capitalized words (natural words / names / labels)', () => {
    for (const t of ['Frame', 'Patch', 'Oakshire', 'Leave', 'Complete']) {
      expect(processSpecialText(t), t).toMatchObject({ skipped: false });
    }
  });
});

describe('isResourcePathText', () => {
  const included = ['img/doodads/', 'img/weapons/', 'data/enemies.json', 'audio/bgm/theme01', 'https://example.com/a.png'];
  it.each(included)('includes %j', (t) => {
    expect(isResourcePathText(t)).toBe(true);
  });
  const excluded = ['and/or', 'Hello world', 'img/', 'a/b c', 'word'];
  it.each(excluded)('excludes %j', (t) => {
    expect(isResourcePathText(t)).toBe(false);
  });
});

describe('isColonNumberCodeText', () => {
  const included = ['potion: 176', 'item: 12: 3', 'Frame: -2'];
  it.each(included)('includes %j', (t) => {
    expect(isColonNumberCodeText(t)).toBe(true);
  });
  const excluded = ['Note: three', 'Hello: world', '12:30', 'Price is 3: dollars'];
  it.each(excluded)('excludes %j', (t) => {
    expect(isColonNumberCodeText(t)).toBe(false);
  });
});

describe('isHexColorText', () => {
  const included = ['#000', '#14151f', '#f19648', '#F5D259', '#aabbccdd'];
  it.each(included)('includes %j', (t) => { expect(isHexColorText(t)).toBe(true); });
  const excluded = ['#12', 'No. 5', '#hello world', 'color #fff here'];
  it.each(excluded)('excludes %j', (t) => { expect(isHexColorText(t)).toBe(false); });
});

describe('isPureSymbolText', () => {
  const included = ['--', '====', '$', '-=', '*=', '……', '！！！'];
  it.each(included)('includes %j', (t) => { expect(isPureSymbolText(t)).toBe(true); });
  const excluded = ['', 'hello', '42', '金币'];
  it.each(excluded)('excludes %j', (t) => { expect(isPureSymbolText(t)).toBe(false); });
});

describe('isFilenameText', () => {
  const included = ['.png', '_index.json', 'Doodads.json', 'Quests.json', 'theme01.ogg'];
  it.each(included)('includes %j', (t) => { expect(isFilenameText(t)).toBe(true); });
  const excluded = ['Hello world.txt', 'Mr.Data', 'my file.png', 'plainword'];
  it.each(excluded)('excludes %j', (t) => { expect(isFilenameText(t)).toBe(false); });
});

describe('isCamelCaseCommand', () => {
  const included = ['onClickSound', 'onComplete', 'isPause', 'questNew', 'onReverseComplete'];
  it.each(included)('includes %j', (t) => { expect(isCamelCaseCommand(t)).toBe(true); });
  const excluded = ['hello', 'Hello', 'add', 'hello world', 'McDonald'];
  it.each(excluded)('excludes %j', (t) => { expect(isCamelCaseCommand(t)).toBe(false); });
});

describe('isQuoteFragmentText', () => {
  const included = ['"KatelynFace_2', '"Wanted', '" slot', '10px "', "'RSCinzel',", "' OUTPUT", 'KaraFace02","index', '15","onClickSound', '100","pan'];
  it.each(included)('includes %j', (t) => { expect(isQuoteFragmentText(t)).toBe(true); });
  const excluded = [
    '"Hello world," she said.', "'补给品'？", 'He said "hi there" today.', "Ni'lvyan Scale Vest",
    '" does not exist in the texture cache', '"If found', '"Day 41. The parrot says',
    '"Fate” isn’t real,', '“Seren...” You grunt... "', 'Thank you for your help ... "',
    "'s wound closes.", "'s Party", "'s barrier shatters!",
    "'Sharp claws are great, but you still need wisdom.' I'm stealing that line,",
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isQuoteFragmentText(t)).toBe(false); });
});

describe('isCodeCommentText', () => {
  const included = [
    '// Check if user is an actor.',
    '// TODO: fix this',
    '/* block comment */',
    '// Changes the character image.\n user.setCharacterImage("Harold")',
  ];
  it.each(included)('includes %j', (t) => { expect(isCodeCommentText(t)).toBe(true); });
  const excluded = ['//forums.rpgmakerweb.com/', 'http://example.com', 'Hello // world', 'plain text', ''];
  it.each(excluded)('excludes %j', (t) => { expect(isCodeCommentText(t)).toBe(false); });
});

describe('isCodeExpressionText', () => {
  const included = [
    'user.isActor', 'TextManager.item', 'SceneManager.push', 'Math.randomInt',
    'this.commandQuest.bind', 'Yanfly.Param.CCCCmdName', 'config.rpgsave',
    '=== true', '&& this.isAttack', 'o ? o.atk * 3', '- target.def',
    'return m.isAlive', '0 && user.isAlive', 'm.mhp*0.2',
    '0.5 * $gameParty.agility', '/ $gameTroop.agility', 'font color="white"',
    "' + target.hp;", "text += '/' + target.mhp;", 'userHitRate - targetEvadeRate',
    "!== 'missile'", 'i++', '--count', 'x-1',
    'x * 2', '0.5 + noise * 0.5', 'sin(t) * 0.5', 'clamp(v, 0.0, 1.0)', 'd.x * 2.0',
    '500 + 500 * clickTimes / 120', 'i = 0; i < length;', '1 * x', '0.35 + 0.65 * N',
  ];
  it.each(included)('includes %j', (t) => { expect(isCodeExpressionText(t)).toBe(true); });
  const excluded = [
    'Hello world', 'Mr.Data', 'U.S.A', 'Mr.John.Smith',
    'Wait - come back', 'Level 5 - Hard', 'The value is 10.',
    "Huh? What's that--", 'I could come with--', 'MaxHP Number X-Axis',
    'game-icons.net, CC BY 3.0', 'Add-Type -TypeDefinition @',
    'user.isActor is cute.', '', '   ',
    'Heal +', 'Use +10% HP', 'Level 5 + 5', 'A + B', 'Attack +1', 'Fire + Ice', 'Press + to open menu',
    '+5 Max HP', '+2 hp', '+1 ATK', '+30% Max HP', '2, 5%', '150%, 20', '---Stage1---',
    '+5 hit', '+1 str', '-Tier2-', '-Tier3-',
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isCodeExpressionText(t)).toBe(false); });
});

describe('isPluginRequirementText', () => {
  const included = [
    'Requires YEP_CoreEngine.js',
    'Req YEP_CoreEngine.js',
    'Req YEP_BattleEngineCore & YEP_BuffsStatesCore',
    'This requires YEP_X_VisualHpGauge.js',
    'Requires YEP_CoreEngine.js and YEP_MessageCore.js',
  ];
  it.each(included)('includes %j', (t) => { expect(isPluginRequirementText(t)).toBe(true); });
  const excluded = [
    'Requires attention.', 'This request requires YEP_CoreEngine.js',
    'Requires YEP_CoreEngine.js because it is required.',
    'Requires YEP_CoreEngine.js & other plugins', '',
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isPluginRequirementText(t)).toBe(false); });
});

describe('script comparison operators in isVariableRefText', () => {
  const included = ["$line -eq 'on", '$n -le 0', '$tick % 10 -eq 0', '$k -ne $last'];
  it.each(included)('includes %j', (t) => { expect(isVariableRefText(t)).toBe(true); });
  const excluded = ['$5 -in coins', 'price -eq 5 gold'];
  it.each(excluded)('excludes %j', (t) => { expect(isVariableRefText(t)).toBe(false); });
});

describe('processSpecialText new predicates', () => {
  it('skips hex color as no-translation', () => {
    expect(processSpecialText('#14151f')).toMatchObject({ skipped: true, reason: 'no-translation' });
  });
  it('skips pure symbol and quote fragment as code', () => {
    expect(processSpecialText('--')).toMatchObject({ skipped: true, reason: 'code' });
    expect(processSpecialText('"KatelynFace_2')).toMatchObject({ skipped: true, reason: 'code' });
  });
  it('skips filename as id and camel command as command', () => {
    expect(processSpecialText('Doodads.json')).toMatchObject({ skipped: true, reason: 'id' });
    expect(processSpecialText('onComplete')).toMatchObject({ skipped: true, reason: 'command' });
  });
  it('skips comments, expressions, plugin requirements, and event IDs consistently', () => {
    expect(processSpecialText('// Check if user is an actor.')).toMatchObject({ skipped: true, reason: 'code' });
    expect(processSpecialText('user.isActor')).toMatchObject({ skipped: true, reason: 'code' });
    expect(processSpecialText('Requires YEP_CoreEngine.js')).toMatchObject({ skipped: true, reason: 'code' });
    expect(processSpecialText('EV096 - Garret')).toMatchObject({ skipped: true, reason: 'id' });
    expect(processSpecialText('GAL+ YOakshireRebuildCloseup06')).toMatchObject({ skipped: true, reason: 'id' });
    expect(processSpecialText("'s wound closes.")).toMatchObject({ skipped: false });
    expect(processSpecialText('"If found')).toMatchObject({ skipped: false });
  });
});

describe('isShaderCodeText', () => {
  const included = [
    'attribute',
    'uniform float gamma;\nuniform float contrast;\nuniform float saturation;',
    '_max + _min',
    'vec2 coord',
    'vec2 coord, vec2 size',
    'precision mediump float;',
    'float n, vec2 p',
    'uSampler, fragCoord, filterArea.xy, v_rgbNW, v_rgbNE, v_rgbSW, v_rgbSE, v_rgbM',
    '%SPRITE_UNIFORMS%',
    'uniform2f uS',
    'tine + 1.0, 0.5 + _sign * 0.5, 1.5 + _sign * 0.5',
    'Scene_Test1,Scene_Test2,Scene_Test3',
    'uniform float alpha;',
    'uSampler, fragCoord', 'd.x, -d.y', 'text.y, text.x', 'filterClamp.x, filterClamp.z',
    'Pi0.yy, Pi1.yy', 'mask, vMaskCoord', '-dir.y, dir.x',
    'uniform, vTextureCoord',
  ];
  it.each(included)('includes %j', (t) => { expect(isShaderCodeText(t)).toBe(true); });
  const excluded = [
    'float away',
    'the sampler platter, with fresh herbs',
    'The texture (soft) is lovely',
    'Deals Holy damage. Restores 3% HP each turn.10% chance to inflict Paralysis on hit.',
    'the Oakshire race, Gold Dice, the Ornesse Pub shift, the persuasion cards and the countdown timer. Place after MatchCardLottery and RS_PremiumUI.',
    'fewer particles, softer screen flashes and shakes. Place after RS_OptionsUI.',
    'Deprecation warning. Please update YEP_CoreEngine. ScreenSprite is not a sprite, it has graphics inside.',
    'MAX_KERNELSIZE almost always.\n// So use uKernelSize directly.',
    'FffffaaaaaaaAAAHHHH!',
    'HahahaYYAAAAHHH!',
    'vector silhouettes for the premium menus',
    'Hello world',
    'Click the attack button.', 'uSampler is ready to use.', 'The wind is blowing.',
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isShaderCodeText(t)).toBe(false); });
});

describe('isPluginDiagnosticText', () => {
  const included = [
    'PIXI.RESOLUTION has been deprecated, please use PIXI.settings.RESOLUTION',
    'The blendModes has been moved to BLEND_MODES, please use BLEND_MODES from now on.',
    'floating point textures not available',
    'no child_process',
    'RS_EnemyWander switched off',
    'RS_PremiumUI needs RS_MenuUI',
    'RS_PremiumUI needs RS_MenuUI and YEP_EquipCore',
    'RS_Story when',
    'RS_StateFX shader',
    'RS_Elites pick',
    'live RS_Summons 168',
    'live RS_Balance over RS_PremiumBattle 238 over Olivia 8747',
    'Steamworks failed to initialize.',
    'Steamworks is not Initialized.',
    'Unable to get stats for achievement. Is Steamworks Initialized?',
    'An error occurred when attempting to get player count. Is Steamworks Initialized?',
    'Battle System OTB Error',
  ];
  it.each(included)('includes %j', (t) => { expect(isPluginDiagnosticText(t)).toBe(true); });
  const excluded = [
    'RS_Credits epilogue card',
    'RS_Credits epilogue card and more',
    'Requires attention.',
    'Hello world',
    'Steamworks error messages are useful.',
    'Steamworks is a platform.',
    'Battle System is ready',
    '',
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isPluginDiagnosticText(t)).toBe(false); });
});

describe('isCssDeclarationText', () => {
  const included = [
    '@font-face',
    '@media',
    '@a',
    'rgba',
    '1px solid #1a1a1a',
    '0px 0px 0px 0px #999',
    '0px 0px 0px #999',
    '1px 1px 0 #222',
    '2px dashed #fff',
    'text/css', 'audio/mp4', 'image/png',
    '-webkit-playsinline', 'webkitbeginfullscreen', '-ms-content-zooming',
    'rgba(0, 0, 0, 0.5)', 'rgba(255, 255, 255, 0)',
    '1.2em sans-serif', "1.5em 'RSCinzel'", '1.2em Arial, sans-serif',
    'Consolas, Andale Mono, monospace', ', -1px -1px 0 rgba', '-1px -1px 0 rgba(0,0,0,0.5)',
  ];
  it.each(included)('includes %j', (t) => { expect(isCssDeclarationText(t)).toBe(true); });
  const excluded = [
    'The color is #fff',
    '1px solid #1a1a1a is the border',
    'Hello world',
    '#14151f',
    '@font-face is my favorite rule',
    'The border color is rgba(0, 0, 0, 0.5)',
    'Use text/css for stylesheets',
    'Select Arial, sans-serif font',
    'This is -webkit-playsinline now',
    'Mseumentrance', 'MSGCORE', 'MSP', '50% HP Color', '25% HP Color',
    '',
  ];
  it.each(excluded)('excludes %j', (t) => { expect(isCssDeclarationText(t)).toBe(false); });
});

describe('extended isIdTokenText markers', () => {
  const included = ['Command_', 'msgimg_', '1HeroFacefemale_1', '2026_GlyphGraphic', '#sort', '#pD.', 'MiniSignal#has'];
  it.each(included)('includes %j', (t) => { expect(isIdTokenText(t)).toBe(true); });
  const excluded = ['Hello_ world', '2026 Summer', '1HeroFace is ready', 'RS_Credits epilogue card', 'a # sort'];
  it.each(excluded)('excludes %j', (t) => { expect(isIdTokenText(t)).toBe(false); });
});
