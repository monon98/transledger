import { describe, it, expect } from 'vitest';
import { classifyEntryText, isSkippableText, TEXT_RULES } from '../../../src/domain/text/rules.js';

describe('classifyEntryText generic skips', () => {
  it('skips pure numbers as numeric', () => {
    expect(classifyEntryText('42')).toEqual({ skipReason: 'numeric', tags: [] });
    expect(classifyEntryText('1,234')).toEqual({ skipReason: 'numeric', tags: [] });
  });

  it('skips pure code as code', () => {
    expect(classifyEntryText('const x = 1;').skipReason).toBe('code');
    expect(classifyEntryText('Add-Type -TypeDefinition @').skipReason).toBe('code');
    expect(classifyEntryText('box,48,48,0,0').skipReason).toBe('code');
  });

  it('skips numeric tuples as numeric', () => {
    expect(classifyEntryText('65,145,65,0.75').skipReason).toBe('numeric');
    expect(classifyEntryText('2, 2').skipReason).toBe('numeric');
  });

  it('skips variable refs as code', () => {
    expect(classifyEntryText('$gameVariables.value').skipReason).toBe('code');
    expect(classifyEntryText('248 || $gameMap.mapId').skipReason).toBe('code');
  });

  it('skips id tokens as id', () => {
    expect(classifyEntryText('EV001').skipReason).toBe('id');
    expect(classifyEntryText('fog4').skipReason).toBe('id');
    expect(classifyEntryText('welcome_to_adorevia').skipReason).toBe('id');
    expect(classifyEntryText('2e2e3761362c612h313530262568252868').skipReason).toBe('id');
  });

  it('skips PascalCase command as command', () => {
    expect(classifyEntryText('ShowMessage').skipReason).toBe('command');
  });

  it('skips multi-token command sequence as command', () => {
    expect(classifyEntryText('TransitionHistory saveMapPos').skipReason).toBe('command');
    expect(classifyEntryText('MapControls clearGui').skipReason).toBe('command');
    expect(classifyEntryText('SmartPath -1 Wait').skipReason).toBe('command');
  });

  it('does not skip capitalized natural phrases without compound token', () => {
    expect(classifyEntryText('Thank You').skipReason).toBeNull();
    expect(classifyEntryText('Save Game').skipReason).toBeNull();
    expect(classifyEntryText('New Game Plus').skipReason).toBeNull();
  });

  it('does not skip normal text', () => {
    expect(classifyEntryText('Hello world, this is a sentence.')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('Oakshire')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('Add')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('MOUSE NAME Father')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('LEVEL 5')).toEqual({ skipReason: null, tags: [] });
  });

  it('skips new debris predicates (hex/symbol/filename/camel/quote/script-op)', () => {
    expect(classifyEntryText('#14151f').skipReason).toBe('numeric');
    expect(classifyEntryText('--').skipReason).toBe('code');
    expect(classifyEntryText('Doodads.json').skipReason).toBe('id');
    expect(classifyEntryText('onComplete').skipReason).toBe('command');
    expect(classifyEntryText('"KatelynFace_2').skipReason).toBe('code');
    expect(classifyEntryText("$line -eq 'on").skipReason).toBe('code');
    expect(classifyEntryText('//forums.rpgmakerweb.com/')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('use_item').skipReason).toBe('id');
    expect(classifyEntryText('MOUSE ICON 48').skipReason).toBe('id');
  });

  it('skips technical comments, expressions, plugin requirements, and event/resource IDs', () => {
    expect(classifyEntryText('// Check if user is an actor.')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('user.isActor')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('Requires YEP_CoreEngine.js')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('EV096 - Garret')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('GAL+ YOakshireRebuildCloseup06')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('HO_fairy-default')).toEqual({ skipReason: 'id', tags: [] });
  });

  it('keeps natural dialogue fragments and prose lesson logs translatable', () => {
    expect(classifyEntryText("'s wound closes.")).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('"If found')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('" does not exist in the texture cache')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('“Seren...” You grunt... "')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('DAY 41 — LESSON LEARNED')).toEqual({ skipReason: null, tags: [] });
  });

  it('skips shader, plugin diagnostic, CSS declarations and extended IDs', () => {
    expect(classifyEntryText('uniform float gamma;\nuniform float contrast;')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('uSampler, fragCoord, filterArea.xy, v_rgbNW, v_rgbNE')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('RS_PremiumUI needs RS_MenuUI')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('PIXI.RESOLUTION has been deprecated, please use PIXI.settings.RESOLUTION')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('1px solid #1a1a1a')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('@font-face')).toEqual({ skipReason: 'code', tags: [] });
    expect(classifyEntryText('Command_')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('1HeroFacefemale_1')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('#sort')).toEqual({ skipReason: 'id', tags: [] });
    expect(classifyEntryText('MiniSignal#has')).toEqual({ skipReason: 'id', tags: [] });
  });

  it('does not skip natural prose that mentions float, sampler, texture or a period', () => {
    expect(classifyEntryText('float away')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('Deals Holy damage. Restores 3% HP each turn.10% chance to inflict Paralysis on hit.')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('the Oakshire race, Gold Dice, the Ornesse Pub shift, the persuasion cards and the countdown timer. Place after MatchCardLottery and RS_PremiumUI.')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('Deprecation warning. Please update YEP_CoreEngine. ScreenSprite is not a sprite, it has graphics inside.')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('the sampler platter, with fresh herbs')).toEqual({ skipReason: null, tags: [] });
    expect(classifyEntryText('RS_Credits epilogue card')).toEqual({ skipReason: null, tags: [] });
  });

  it('generic rules also apply under rvpacker context', () => {
    expect(classifyEntryText('42', { format: 'rvpacker-txt' }).skipReason).toBe('numeric');
  });
});

describe('classifyEntryText rvpacker tag', () => {
  it('tags IN-GAME entries only under rvpacker-txt format', () => {
    expect(classifyEntryText('Some Name', { format: 'rvpacker-txt', inGame: true })).toEqual({ skipReason: null, tags: ['in-game-name'] });
    // txt 层改名后的新格式值同样适用（旧值 rvpacker-txt 仍可读）
    expect(classifyEntryText('Some Name', { format: 'txt', inGame: true })).toEqual({ skipReason: null, tags: ['in-game-name'] });
  });

  it('does not tag without rvpacker format', () => {
    expect(classifyEntryText('Some Name', { inGame: true }).tags).toEqual([]);
    expect(classifyEntryText('Some Name', { format: 'other', inGame: true }).tags).toEqual([]);
  });

  it('does not tag non-IN-GAME entries', () => {
    expect(classifyEntryText('Some Name', { format: 'rvpacker-txt' }).tags).toEqual([]);
  });
});

describe('isSkippableText', () => {
  it('matches skip dispositions', () => {
    expect(isSkippableText('42')).toBe(true);
    expect(isSkippableText('GoTo')).toBe(true);
    expect(isSkippableText('Hello world')).toBe(false);
  });
});

describe('TEXT_RULES registry', () => {
  it('has generic skips and one rvpacker tag in priority order', () => {
    expect(TEXT_RULES.map((r) => r.id)).toEqual(['numeric', 'hex-color', 'pure-code', 'pure-symbol', 'call-expression', 'control-sequence', 'dollar-ref', 'colon-number', 'quote-fragment', 'id-token', 'resource-path', 'filename', 'code-comment', 'code-expression', 'plugin-requirement', 'shader-code', 'plugin-diagnostic', 'css-declaration', 'pascal-command', 'camel-command', 'command-sequence', 'notetag-line', 'in-game-name']);
    expect(TEXT_RULES.filter((r) => r.scope === 'generic' && r.disposition === 'skip')).toHaveLength(22);
    expect(TEXT_RULES.filter((r) => r.scope === 'rvpacker')).toHaveLength(1);
  });
});
