import { readAssistantRequest } from 'src/utils/assistant-request.js';

describe(readAssistantRequest.name, () => {
  it.each([
    ['photos of Emma by the lake last summer'],
    ['screenshots in Calgary'],
    ['movie night at the lake'],
    ['album covers'],
    ['make an album'],
    ['share'],
    ['favorite photos of mom'],
    ['heart shaped cookies'],
    ['lock screen wallpapers'],
    ['tag sale photos with mom'],
  ])('leaves a search alone: %s', (question) => {
    expect(readAssistantRequest(question)).toBeUndefined();
  });

  it.each([
    [
      'Make an album of these called Lake 2026',
      { tool: 'create_album', arguments: { name: 'Lake 2026' }, about: null },
    ],
    [
      'please create an album of the lake trip.',
      { tool: 'create_album', arguments: { name: 'Lake trip' }, about: 'the lake trip' },
    ],
    [
      'Add photos of Emma to the album “Summer in the Rockies”',
      { tool: 'add_to_album', arguments: { album: 'Summer in the Rockies' }, about: 'photos of Emma' },
    ],
    ['put them in my Banff album', { tool: 'add_to_album', arguments: { album: 'Banff' }, about: null }],
    [
      'Add photos of Emma in Paris to the album Summer',
      { tool: 'add_to_album', arguments: { album: 'Summer' }, about: 'photos of Emma in Paris' },
    ],
    [
      'put the beach photos in album Tofino 2026',
      { tool: 'add_to_album', arguments: { album: 'Tofino 2026' }, about: 'the beach photos' },
    ],
    ['tag these with "Tom and Jerry"', { tool: 'tag', arguments: { tags: ['Tom and Jerry'] }, about: null }],
    [
      'tag these as “Mom and Dad”, cabin and "Tom, Jerry"',
      { tool: 'tag', arguments: { tags: ['Mom and Dad', 'cabin', 'Tom, Jerry'] }, about: null },
    ],
    [
      'tag the receipts from March as receipts and taxes',
      { tool: 'tag', arguments: { tags: ['receipts', 'taxes'] }, about: 'the receipts from March' },
    ],
    ['favourite these photos', { tool: 'favourite', arguments: {}, about: null }],
    ['add sunsets in Tofino to my favorites', { tool: 'favourite', arguments: {}, about: 'sunsets in Tofino' }],
    ['cull the bursts from the soccer game', { tool: 'cull', arguments: {}, about: 'the soccer game' }],
    ['tidy up bursts', { tool: 'cull', arguments: {}, about: null }],
    ['lock the passport scans', { tool: 'move_to_locked', arguments: {}, about: 'the passport scans' }],
    ['Move these to Locked', { tool: 'move_to_locked', arguments: {}, about: null }],
    [
      'share the cabin weekend with Jamie',
      { tool: 'share_with', arguments: { person: 'Jamie' }, about: 'the cabin weekend' },
    ],
    [
      'Make a movie of our trip to Banff called Banff 2026 with the song Harvest Moon',
      {
        tool: 'make_movie',
        arguments: { title: 'Banff 2026', song: 'Harvest Moon' },
        about: 'our trip to Banff',
      },
    ],
    ['make me a movie from these', { tool: 'make_movie', arguments: {}, about: null }],
    ['put these in a new album called Lisbon', { tool: 'create_album', arguments: { name: 'Lisbon' }, about: null }],
    [
      'create a new album called Lisbon with the tram photos',
      { tool: 'create_album', arguments: { name: 'Lisbon' }, about: 'the tram photos' },
    ],
    ['Can you favorite these please?', { tool: 'favourite', arguments: {}, about: null }],
    ['lock these, please', { tool: 'move_to_locked', arguments: {}, about: null }],
    ["tag these with 'Tom and Jerry'", { tool: 'tag', arguments: { tags: ['Tom and Jerry'] }, about: null }],
    [
      "tag these as Mom's birthday and cake",
      { tool: 'tag', arguments: { tags: ["Mom's birthday", 'cake'] }, about: null },
    ],
  ])('reads a request: %s', (question, expected) => {
    expect(readAssistantRequest(question)).toEqual(expected);
  });

  it('does not propose an album without a name', () => {
    expect(readAssistantRequest('make an album of these')).toBeUndefined();
  });
});
