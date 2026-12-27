import { useReducer, useRef } from 'react';
import type { Fill } from '@shared';
import { initialOlder, olderReducer, TAPE_FETCH } from './tape';

/** One tape's "load older" pages (olderReducer), and its page requests: one
 *  per generation at a time (a double click lands before the LOADING render),
 *  and a page or failure from an earlier generation is discarded. */
export function useTapePages() {
  const [pages, dispatch] = useReducer(olderReducer, initialOlder);
  const busy = useRef(-1);
  const load = async (fetchPage: () => Promise<Fill[]>): Promise<void> => {
    const gen = pages.gen;
    if (busy.current === gen) return;
    busy.current = gen;
    dispatch({ type: 'start' });
    try {
      dispatch({ type: 'land', page: await fetchPage(), gen, limit: TAPE_FETCH });
    } catch {
      dispatch({ type: 'fail', gen });
    } finally {
      if (busy.current === gen) busy.current = -1;
    }
  };
  return { pages, dispatch, load };
}
