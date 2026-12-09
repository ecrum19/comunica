import { join } from 'node:path';
import { LoggerVoid } from '@comunica/logger-void';
import { QueryEngine } from '../lib/QueryEngine';
import { QueryEngineFactory } from '../lib/QueryEngineFactory';

interface IEndpointRequest {
  query: string;
  time: number;
}

/**
 * A logger that keeps the info and warning messages.
 */
class CapturingLogger extends LoggerVoid {
  public readonly messages: { level: string; message: string }[] = [];

  public override info(...args: any[]): void {
    this.messages.push({ level: 'info', message: args[0] });
  }

  public override warn(...args: any[]): void {
    this.messages.push({ level: 'warn', message: args[0] });
  }
}

/**
 * Create a fetch function for a SPARQL endpoint that has the given number of results for every query,
 * that respects LIMIT and OFFSET, and that truncates every result to the given number of results.
 * Requests without query obtain the given service description.
 * @param serviceDescription A Turtle service description.
 * @param total The number of results.
 * @param truncateAt The maximum number of results per response.
 * @param requests An array in which the received queries are stored.
 * @param descriptionRequests An array in which the URLs of requests for the service description are stored.
 */
function createEndpointFetch(
  serviceDescription: string,
  total: number,
  truncateAt: number,
  requests: IEndpointRequest[],
  descriptionRequests: string[] = [],
): typeof fetch {
  return async(input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const query = init?.body ?
      new URLSearchParams(String(init.body)).get('query') :
      new URL(url).searchParams.get('query');
    if (!query) {
      descriptionRequests.push(url);
      return new Response(serviceDescription, { status: 200, headers: { 'Content-Type': 'text/turtle' }});
    }
    requests.push({ query, time: Date.now() });

    const limit = /LIMIT (\d+)/u.exec(query);
    const offset = /OFFSET (\d+)/u.exec(query);
    const start = offset ? Number(offset[1]) : 0;
    const end = Math.min(total, start + truncateAt, limit ? start + Number(limit[1]) : total);
    const bindings = [];
    for (let i = start; i < end; i++) {
      bindings.push({ o: { type: 'uri', value: `http://example.org/o${i}` }});
    }
    return new Response(
      JSON.stringify({ head: { vars: [ 'o' ]}, results: { bindings }}),
      { status: 200, headers: { 'Content-Type': 'application/sparql-results+json' }},
    );
  };
}

function createServiceDescription(endpoint: string, restrictions: string): string {
  return `
@prefix sd: <http://www.w3.org/ns/sparql-service-description#> .
@prefix vord: <https://w3id.org/vord#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .

<${endpoint}#service> a sd:Service ;
  sd:endpoint <${endpoint}> ;
  sd:supportedLanguage sd:SPARQL11Query ${restrictions}.
`;
}

const vordRestrictions = `;
  vord:hasRestriction <#results>, <#rate> .

<#results> a vord:Restriction, vord:ResultSizeRestriction ;
  vord:metric vord:resultBindings ;
  vord:maxValue "2"^^xsd:integer ;
  vord:enforcement vord:TruncateResult ;
  vord:hardRestriction true .

<#rate> a vord:Restriction, vord:RateRestriction ;
  vord:metric vord:requestsPerWindow ;
  vord:maxValue "1"^^xsd:integer ;
  vord:windowDuration "PT0.2S"^^xsd:duration ;
  vord:enforcement vord:RejectRequest ;
  vord:hardRestriction true `;

/**
 * Endpoints are passed without forcing their type,
 * as the service descriptions of single forced SPARQL sources are not fetched by default.
 */
describe('System test: QuerySparql with an endpoint that advertises VoRD restrictions', () => {
  let engine: QueryEngine;

  beforeAll(() => {
    engine = new QueryEngine();
  });

  it('obtains all results in pages that are spaced out according to the rate limit', async() => {
    const endpoint = 'http://restricted.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await engine.queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [ endpoint ],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
    })).toArray();

    expect(bindings.map(binding => binding.get('o')!.value)).toEqual([
      'http://example.org/o0',
      'http://example.org/o1',
      'http://example.org/o2',
      'http://example.org/o3',
      'http://example.org/o4',
    ]);
    expect(requests.map(request => request.query)).toEqual([
      'SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o . } LIMIT 2',
      'SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o . } LIMIT 2 OFFSET 2',
      'SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o . } LIMIT 2 OFFSET 4',
    ]);
    // Requests are spaced 200ms apart when they are sent, but the time until they reach the endpoint may vary.
    // Without rate limiting, pages would be requested only a few milliseconds apart.
    for (let i = 1; i < requests.length; i++) {
      expect(requests[i].time - requests[i - 1].time).toBeGreaterThanOrEqual(150);
    }
  });

  it('obtains truncated results from an endpoint without VoRD restrictions', async() => {
    const endpoint = 'http://unrestricted.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await engine.queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [ endpoint ],
      fetch: createEndpointFetch(createServiceDescription(endpoint, ''), 5, 2, requests),
    })).toArray();

    expect(bindings).toHaveLength(2);
    expect(requests).toHaveLength(1);
  });
});

describe('System test: QuerySparql with a forced SPARQL endpoint that advertises VoRD restrictions', () => {
  it('ignores the restrictions by default, as the service description is not fetched', async() => {
    const endpoint = 'http://forced-default.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await new QueryEngine().queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
    })).toArray();

    expect(bindings).toHaveLength(2);
    expect(requests).toHaveLength(1);
  });

  it('respects the restrictions if service descriptions of forced SPARQL sources are fetched', async() => {
    const engine = await new QueryEngineFactory()
      .create({ configPath: join(__dirname, 'assets', 'config-fetch-service-description.json') });
    const endpoint = 'http://forced-fetching.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await engine.queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(requests).toHaveLength(3);
  }, 60_000);
});

describe('System test: QuerySparql with endpoint restrictions provided by the user', () => {
  const query = 'SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }';
  let engine: QueryEngine;

  beforeAll(() => {
    engine = new QueryEngine();
  });

  it('respects restrictions provided as objects for an endpoint without service description', async() => {
    const endpoint = 'http://provided-objects.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(createServiceDescription(endpoint, ''), 5, 2, requests),
      endpointRestrictions: {
        [endpoint]: [
          { type: 'resultSize', maxValue: 2, enforcement: 'truncate' },
          { type: 'rate', maxValue: 1, windowDuration: 'PT0.2S' },
        ],
      },
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(requests).toHaveLength(3);
    for (let i = 1; i < requests.length; i++) {
      expect(requests[i].time - requests[i - 1].time).toBeGreaterThanOrEqual(150);
    }
  });

  it('respects restrictions provided as a VoRD description at a URL', async() => {
    const endpoint = 'http://provided-description.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    // The fetch function returns the service description with restrictions for every request without query.
    const bindings = await (await engine.queryBindings(query, {
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
      endpointRestrictions: { [endpoint]: 'http://provided-description.example.org/vord.ttl' },
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(requests).toHaveLength(3);
  });

  it('replaces the restrictions that the endpoint advertises', async() => {
    const endpoint = 'http://provided-replaced.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
      endpointRestrictions: { [endpoint]: []},
    })).toArray();

    // Without the advertised result size restriction, results are not requested in pages, and are truncated.
    expect(bindings).toHaveLength(2);
    expect(requests).toHaveLength(1);
  });

  it('rejects local files, as this engine cannot read them', async() => {
    const endpoint = 'http://provided-file.example.org/sparql';
    await expect(engine.queryBindings(query, {
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(createServiceDescription(endpoint, ''), 5, 2, []),
      endpointRestrictions: { [endpoint]: 'vord.ttl' },
    })).rejects.toThrow('can only be read by engines that can query local files, such as @comunica/query-sparql-file');
  });

  it('rejects invalid restrictions', async() => {
    const endpoint = 'http://provided-invalid.example.org/sparql';
    await expect(engine.queryBindings(query, {
      sources: [{ type: 'sparql', value: endpoint }],
      endpointRestrictions: { [endpoint]: [{ type: 'rate', maxValue: 1 }]},
    })).rejects.toThrow(`Restriction 0 of ${endpoint} needs a windowDuration, such as 'PT1M'`);
  });
});

describe('System test: QuerySparql with endpoint restrictions provided by the user, in other modes', () => {
  const query = 'SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }';
  const advertisedEquivalent = [
    {
      type: 'resultSize',
      metric: 'vord:resultBindings',
      maxValue: 2,
      enforcement: 'truncate',
      hardRestriction: true,
    },
    {
      type: 'rate',
      metric: 'vord:requestsPerWindow',
      maxValue: 1,
      windowDuration: 'PT0.2S',
      enforcement: 'reject',
    },
  ];
  let engine: QueryEngine;

  beforeAll(() => {
    engine = new QueryEngine();
  });

  it('does not fetch the service description in the provided-only mode', async() => {
    const endpoint = 'http://provided-only.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const descriptionRequests: string[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createEndpointFetch(createServiceDescription(endpoint, ''), 5, 2, requests, descriptionRequests),
      endpointRestrictions: { [endpoint]: [{ type: 'resultSize', maxValue: 2, enforcement: 'truncate' }]},
      endpointRestrictionsMode: 'provided-only',
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(requests).toHaveLength(3);
    expect(descriptionRequests).toEqual([]);
  });

  it('only skips the service descriptions of endpoints with provided restrictions in provided-only mode', async() => {
    const provided = 'http://provided-only-a.example.org/sparql';
    const other = 'http://provided-only-b.example.org/sparql';
    const descriptionRequests: string[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [ provided, other ],
      fetch: createEndpointFetch(createServiceDescription(other, ''), 5, 5, [], descriptionRequests),
      endpointRestrictions: { [provided]: []},
      endpointRestrictionsMode: 'provided-only',
    })).toArray();

    expect(bindings).toHaveLength(10);
    expect(descriptionRequests).toEqual([ other ]);
  });

  it('reports that provided restrictions match the advertised ones in the compare mode', async() => {
    const endpoint = 'http://compare-match.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const descriptionRequests: string[] = [];
    const logger = new CapturingLogger();
    const bindings = await (await engine.queryBindings(query, {
      // The service description of a single forced SPARQL source is fetched in the compare mode.
      sources: [{ type: 'sparql', value: endpoint }],
      fetch: createEndpointFetch(
        createServiceDescription(endpoint, vordRestrictions),
        5,
        2,
        requests,
        descriptionRequests,
      ),
      endpointRestrictions: { [endpoint]: advertisedEquivalent },
      endpointRestrictionsMode: 'compare',
      log: logger,
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(descriptionRequests).toEqual([ endpoint ]);
    expect(logger.messages).toContainEqual({
      level: 'info',
      message: `The restrictions provided for ${endpoint} match the ones it advertises (2 restrictions)`,
    });
  });

  it('warns that provided restrictions do not match the advertised ones in compare mode, and uses them', async() => {
    const endpoint = 'http://compare-mismatch.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const logger = new CapturingLogger();
    const bindings = await (await engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createEndpointFetch(createServiceDescription(endpoint, vordRestrictions), 5, 2, requests),
      endpointRestrictions: { [endpoint]: [{ type: 'rate', maxValue: 10, windowDuration: 'PT1S' }]},
      endpointRestrictionsMode: 'compare',
      log: logger,
    })).toArray();

    // The provided restrictions are used: without a result size restriction, results are truncated.
    expect(bindings).toHaveLength(2);
    expect(logger.messages).toContainEqual({
      level: 'warn',
      message: `The restrictions provided for ${endpoint} do not match the ones it advertises: rate differs in maxValue (provided 10, advertised 1), windowDuration (provided 1000, advertised 200); not provided: resultSize`,
    });
  });

  it('rejects an unknown mode', async() => {
    await expect(engine.queryBindings(query, {
      sources: [ 'http://mode.example.org/sparql' ],
      endpointRestrictionsMode: <any> 'merge',
    })).rejects.toThrow(
      'The endpointRestrictionsMode context entry must be one of replace, compare, provided-only, but was "merge"',
    );
  });
});

describe('System test: QuerySparql with endpoints that require identification or have a usage budget', () => {
  let engine: QueryEngine;

  beforeAll(() => {
    engine = new QueryEngine();
  });

  it('identifies itself only to the endpoints that require it', async() => {
    const identified = 'http://identified.example.org/sparql';
    const open = 'http://open.example.org/sparql';
    const fromHeaders: Record<string, (string | null)[]> = { [identified]: [], [open]: []};
    const descriptions: Record<string, string> = {
      [identified]: createServiceDescription(identified, `;
  vord:hasRestriction <#contact> .

<#contact> a vord:Restriction, vord:IdentificationRestriction ;
  vord:identificationHeader <http://www.w3.org/2011/http-headers#from> ;
  vord:identificationFormat vord:EmailAddress ;
  vord:enforcement vord:RejectRequest ;
  vord:hardRestriction true `),
      [open]: createServiceDescription(open, ''),
    };
    const fetchers = Object.fromEntries(Object.entries(descriptions)
      .map(([ endpoint, description ]) => [ endpoint, createEndpointFetch(description, 2, 10, []) ]));
    const bindings = await (await engine.queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [ identified, open ],
      '@comunica/bus-http:client-contact': { email: 'bench@example.org' },
      fetch: async(input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const endpoint = Object.keys(fetchers).find(candidate => url.startsWith(candidate))!;
        const query = init?.body ?
          new URLSearchParams(String(init.body)).get('query') :
          new URL(url).searchParams.get('query');
        if (query) {
          fromHeaders[endpoint].push(new Headers(init?.headers).get('from'));
        }
        return fetchers[endpoint](input, init);
      },
    })).toArray();

    expect(bindings).toHaveLength(4);
    expect(fromHeaders[identified].length).toBeGreaterThan(0);
    expect(fromHeaders[identified].every(from => from === 'bench@example.org')).toBe(true);
    expect(fromHeaders[open].length).toBeGreaterThan(0);
    expect(fromHeaders[open].every(from => from === null)).toBe(true);
  });

  it('spaces out requests according to the remaining usage budget that the endpoint reports', async() => {
    const endpoint = 'http://metered.example.org/sparql';
    const requests: IEndpointRequest[] = [];
    const endpointFetch = createEndpointFetch(createServiceDescription(endpoint, `;
  vord:hasRestriction <#results>, <#budget> .

<#results> a vord:Restriction, vord:ResultSizeRestriction ;
  vord:metric vord:resultBindings ;
  vord:maxValue "2"^^xsd:integer ;
  vord:enforcement vord:TruncateResult ;
  vord:hardRestriction true .

<#budget> a vord:Restriction, vord:CostModelRestriction ;
  vord:metric vord:costUnitsPerWindow ;
  vord:maxValue "1"^^xsd:integer ;
  vord:windowDuration "PT0.2S"^^xsd:duration ;
  vord:costModel <#units> ;
  vord:httpSignalHeader <https://example.org/headers#x-ratelimit-remaining> ;
  vord:returnsStatusCode "429"^^xsd:integer ;
  vord:enforcement vord:RejectRequest ;
  vord:hardRestriction true `), 5, 2, requests);
    const bindings = await (await engine.queryBindings('SELECT ?o WHERE { <http://example.org/s> <http://example.org/p> ?o }', {
      sources: [ endpoint ],
      fetch: async(input: RequestInfo | URL, init?: RequestInit) => {
        const response = await endpointFetch(input, init);
        response.headers.set('x-ratelimit-remaining', '0');
        return response;
      },
    })).toArray();

    expect(bindings).toHaveLength(5);
    expect(requests.length).toBeGreaterThanOrEqual(3);
    // After the first request, the budget of one unit per 0.2 s (with the safety margin) paces the others.
    for (let i = 1; i < requests.length; i++) {
      expect(requests[i].time - requests[i - 1].time).toBeGreaterThanOrEqual(180);
    }
  });
});

describe('System test: QuerySparql with an endpoint that only accepts queries with GET', () => {
  // Long enough to be sent with POST by default, as its GET URL would be longer than 600 characters.
  const query = `SELECT ?o WHERE { <http://example.org/${'s'.repeat(600)}> <http://example.org/p> ?o }`;
  let engine: QueryEngine;

  beforeAll(() => {
    engine = new QueryEngine();
  });

  /**
   * Create a fetch function for an endpoint that refuses POST requests with 403, as Bgee's endpoint does.
   * @param serviceDescription A Turtle service description.
   * @param methods An array in which the methods of the received queries are stored.
   */
  function createGetOnlyFetch(serviceDescription: string, methods: string[]): typeof fetch {
    const endpointFetch = createEndpointFetch(serviceDescription, 2, 10, []);
    return async(input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        methods.push('POST');
        return new Response('<html>Forbidden</html>', { status: 403, headers: { 'Content-Type': 'text/html' }});
      }
      if (new URL(input instanceof Request ? input.url : String(input)).searchParams.has('query')) {
        methods.push('GET');
      }
      return endpointFetch(input, init);
    };
  }

  it('sends long queries with GET if the endpoint advertises that it only accepts GET', async() => {
    const endpoint = 'http://get-only.example.org/sparql';
    const methods: string[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createGetOnlyFetch(createServiceDescription(endpoint, `;
  vord:hasRestriction <#getOnly> .

<#getOnly> a vord:Restriction, vord:RequestMethodRestriction ;
  vord:allowedRequestMethod vord:QueryViaGet ;
  vord:enforcement vord:RejectRequest ;
  vord:returnsStatusCode "403"^^xsd:integer ;
  vord:hardRestriction true `), methods),
    })).toArray();

    expect(bindings).toHaveLength(2);
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every(method => method === 'GET')).toBe(true);
  });

  it('sends long queries with GET if the user provides that the endpoint only accepts GET', async() => {
    const endpoint = 'http://get-only-provided.example.org/sparql';
    const methods: string[] = [];
    const bindings = await (await engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createGetOnlyFetch(createServiceDescription(endpoint, ''), methods),
      endpointRestrictions: { [endpoint]: [{ type: 'requestMethod', allowedRequestMethods: [ 'vord:QueryViaGet' ]}]},
    })).toArray();

    expect(bindings).toHaveLength(2);
    expect(methods.length).toBeGreaterThan(0);
    expect(methods.every(method => method === 'GET')).toBe(true);
  });

  it('sends long queries with POST, which the endpoint refuses, without a restriction', async() => {
    const endpoint = 'http://get-only-unknown.example.org/sparql';
    const methods: string[] = [];
    await expect(engine.queryBindings(query, {
      sources: [ endpoint ],
      fetch: createGetOnlyFetch(createServiceDescription(endpoint, ''), methods),
      httpRetryCount: 0,
    }).then(result => result.toArray())).rejects.toThrow('403');
    expect(methods[0]).toBe('POST');
  });
});
