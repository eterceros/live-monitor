import { createContext } from 'react';

/**
 * Lets a bubble read its own spoken summary again without owning a voice: the
 * chat panel provides `{ supported, speaking, replayId, replay(id, blocks), stop() }`
 * and the bubble asks for its summary by an id of its own, so only the one that
 * is being read shows «stop».
 */
export const VoiceReplayContext = createContext(null);

// Pure, so it lives with the other voice rules (testable without React).
export { lastSpokenReply } from './voice.js';
