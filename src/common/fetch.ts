export type Fetcher = typeof fetch;

export function detachFetcher(fetcher: Fetcher): Fetcher {
  return (input, init) => fetcher(input, init);
}
