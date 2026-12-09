import { PassThrough } from 'node:stream';
import { ActorQuerySerializeSparql } from '@comunica/actor-query-serialize-sparql';
import { KeysCore, KeysHttp, KeysInitQuery } from '@comunica/context-entries';
import { ActionContext, ActionContextKey } from '@comunica/core';
import type { IActionContext, IDataset, IEndpointRestriction, QueryResultCardinality } from '@comunica/types';
import { AlgebraFactory, Algebra } from '@comunica/utils-algebra';
import { BindingsFactory } from '@comunica/utils-bindings-factory';
import { MetadataValidationState } from '@comunica/utils-metadata';
import { assignOperationEquivalentQueryString } from '@comunica/utils-query-operation';
import type * as RDF from '@rdfjs/types';
import { ArrayIterator, wrap } from 'asynciterator';
import { DataFactory } from 'rdf-data-factory';

// Needed to load Headers
import 'jest-rdf';
import { Readable } from 'readable-stream';
import { QuerySourceSparql } from '../lib/QuerySourceSparql';
import '@comunica/utils-jest';

/**
 * Match a context that equals the given context, extended with an abort signal for count requests.
 * @param context The expected context without abort signal.
 */
function contextWithAbortSignal(context: IActionContext): any {
  return {
    asymmetricMatch(actual: IActionContext): boolean {
      if (!(actual.get(KeysHttp.httpAbortSignal) instanceof AbortSignal)) {
        return false;
      }
      try {
        expect(actual.delete(KeysHttp.httpAbortSignal)).toEqual(context);
        return true;
      } catch {
        return false;
      }
    },
    toString: () => 'contextWithAbortSignal',
  };
}

const DF = new DataFactory();
const AF = new AlgebraFactory();
const BF = new BindingsFactory(DF);
const url = 'http://example.org/sparql';

function testUrl(label: string): string {
  return `https://ex/${label}`;
}
const iriS = DF.namedNode(testUrl('s'));
const iriP = DF.namedNode(testUrl('p'));
const iriO = DF.namedNode(testUrl('o'));

function isCountQuery(query: string): boolean {
  return query.indexOf('COUNT') > 0;
}

describe('QuerySourceSparql', () => {
  let logger: any;
  let ctx: IActionContext;
  let lastQuery: string;
  const mediatorHttp: any = {
    mediate: jest.fn((action: any) => {
      const query: string = action.init.method === 'GET' ? action.input : action.init.body.toString();
      lastQuery = query;
      return {
        headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
        body: isCountQuery(query) ?
          Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": {
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
          Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": {
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
        ok: true,
      };
    }),
  };
  const mediatorQuerySerialize: any = {
    mediate: jest.fn((action: any) => new ActorQuerySerializeSparql(<any> {
      bus: { subscribe: jest.fn() },
    }).run(action)),
  };
  let source: QuerySourceSparql;

  beforeEach(() => {
    jest.clearAllMocks();
    logger = { warn: jest.fn() };
    ctx = new ActionContext({
      [KeysCore.log.name]: logger,
      [KeysInitQuery.queryFormat.name]: { language: 'sparql', version: '1.1' },
    });
    source = new QuerySourceSparql(
      url,
      url,
      ctx,
      mediatorHttp,
      mediatorQuerySerialize,
      'values',
      DF,
      AF,
      BF,
      false,
      64,
      10000,
      true,
      true,
      0,
      false,

      {},
    );
  });

  describe('getSelectorShape', () => {
    it('should return a selector shape', async() => {
      await expect(source.getSelectorShape()).resolves.toEqual({
        type: 'conjunction',
        children: [
          {
            type: 'disjunction',
            children: [
              {
                type: 'operation',
                operation: { operationType: 'wildcard' },
                joinBindings: true,
              },
            ],
          },
          {
            type: 'negation',
            child: {
              type: 'operation',
              operation: { operationType: 'type', type: Algebra.Types.DISTINCT },
              children: [
                {
                  type: 'operation',
                  operation: { operationType: 'type', type: Algebra.Types.CONSTRUCT },
                  children: [
                    {
                      type: 'operation',
                      operation: { operationType: 'wildcard' },
                      joinBindings: true,
                    },
                  ],
                },
              ],
            },
          },
        ],
      });
    });
  });

  describe('getFilterFactor', () => {
    it('should return 1', async() => {
      await expect(source.getFilterFactor()).resolves.toBe(1);
    });
  });

  describe('toString', () => {
    it('should return a string representation', async() => {
      expect(source.toString()).toBe(`QuerySourceSparql(${url})`);
    });
  });

  describe('when a physical query plan is logged', () => {
    let planNode: any;
    let planContext: IActionContext;

    beforeEach(() => {
      planNode = { appendMetadata: jest.fn(), adoptInput: jest.fn(), setOutput: jest.fn() };
      planContext = ctx.set(KeysInitQuery.physicalQueryPlanNode, planNode);
    });

    it('should report the query that is sent for bindings', async() => {
      await source.queryBindings(AF.createPattern(iriS, DF.variable('p'), iriO), planContext).toArray();

      expect(planNode.appendMetadata).toHaveBeenCalledWith({
        sourceQuery: `SELECT ?p WHERE { <${testUrl('s')}> ?p <${testUrl('o')}> . }`,
      });
    });

    it('should report the query that is sent for quads', async() => {
      // The stubbed endpoint always answers with bindings, which the quad parser rejects
      await source.queryQuads(AF.createConstruct(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        [ AF.createPattern(iriS, DF.variable('p'), iriO) ],
      ), planContext).toArray().catch(() => {
        // Ignore
      });

      expect(planNode.appendMetadata).toHaveBeenCalledWith({ sourceQuery: expect.stringContaining('CONSTRUCT') });
    });

    it('should report the query that is sent for a boolean', async() => {
      // The stubbed endpoint always answers with bindings, which the ASK parser rejects
      await source.queryBoolean(<any> AF.createAsk(AF.createPattern(iriS, DF.variable('p'), iriO)), planContext)
        .catch(() => {
          // Ignore
        });

      expect(planNode.appendMetadata).toHaveBeenCalledWith({ sourceQuery: expect.stringContaining('ASK') });
    });

    it('should report the query that is sent for a void operation', async() => {
      await source.queryVoid(AF.createDeleteInsert([ AF.createPattern(iriS, iriP, iriO) ]), planContext);

      expect(planNode.appendMetadata).toHaveBeenCalledWith({ sourceQuery: expect.stringContaining('DELETE') });
    });

    it('should count the HTTP requests it makes', async() => {
      await source.queryBindings(AF.createPattern(iriS, DF.variable('p'), iriO), planContext).toArray();

      expect(planNode.appendMetadata).toHaveBeenCalledWith({ httpRequests: 1 });
      expect(planNode.appendMetadata).toHaveBeenCalledWith({ httpRequests: 2 });
    });

    it('should not count HTTP requests without a plan node', async() => {
      await source.queryBindings(AF.createPattern(iriS, DF.variable('p'), iriO), ctx).toArray();

      expect(planNode.appendMetadata).not.toHaveBeenCalled();
    });
  });

  describe('queryBindings', () => {
    it('should return data', async() => {
      await expect(source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
      ), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: contextWithAbortSignal(ctx),
        init: {
          body: new URLSearchParams({ query: `SELECT ( COUNT( * ) AS ?count ) WHERE { <${testUrl('s')}> ?p <${testUrl('o')}> . }` }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should return data with local cardinality estimation', async() => {
      jest.spyOn(source, 'estimateOperationCardinality').mockResolvedValue({
        type: 'estimate',
        value: 1,
        dataset: url,
      });
      await expect(source.queryBindings(AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o')), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(1);
    });

    it('should return data with quoted triples', async() => {
      const thisMediator: any = {
        mediate: jest.fn((action: any) => {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": {
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "s" ]
  } ,
  "results": {
    "bindings": [
      {
        "s": { "type": "triple", "value": { "subject": { "type": "uri" , "value": "s1" }, "predicate": { "type": "uri" , "value": "p1" }, "object": { "type": "uri" , "value": "o1" } } }
      },
      {
        "s": { "type": "triple", "value": { "subject": { "type": "uri" , "value": "s2" }, "predicate": { "type": "uri" , "value": "p2" }, "object": { "type": "uri" , "value": "o2" } } }
      },
      {
        "s": { "type": "triple", "value": { "subject": { "type": "uri" , "value": "s3" }, "predicate": { "type": "uri" , "value": "p3" }, "object": { "type": "uri" , "value": "o3" } } }
      }
    ]
  }
}` ]),
            ok: true,
          };
        }),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(AF.createPattern(
        DF.variable('s'),
        iriP,
        iriO,
      ), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            s: DF.quad(DF.namedNode('s1'), DF.namedNode('p1'), DF.namedNode('o1')),
          }),
          BF.fromRecord({
            s: DF.quad(DF.namedNode('s2'), DF.namedNode('p2'), DF.namedNode('o2')),
          }),
          BF.fromRecord({
            s: DF.quad(DF.namedNode('s3'), DF.namedNode('p3'), DF.namedNode('o3')),
          }),
        ]);
    });

    it('should return data with quoted triple patterns', async() => {
      const thisMediator: any = {
        mediate: jest.fn((action: any) => {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": {
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "s" ]
  } ,
  "results": {
    "bindings": [
      {
        "s": { "type": "uri" , "value": "s1" }
      },
      {
        "s": { "type": "uri" , "value": "s2" }
      },
      {
        "s": { "type": "uri" , "value": "s3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        }),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(
        source.queryBindings(AF.createPattern(
          DF.quad(DF.variable('s'), iriP, iriO),
          iriP,
          iriO,
          DF.defaultGraph(),
        ), ctx),
      ).toEqualBindingsStream([
        BF.fromRecord({
          s: DF.namedNode('s1'),
        }),
        BF.fromRecord({
          s: DF.namedNode('s2'),
        }),
        BF.fromRecord({
          s: DF.namedNode('s3'),
        }),
      ]);
    });

    it('should return data for a web stream', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: require('readable-stream-node-to-web')(isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ])),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
      ), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);
    });

    it('should emit metadata', async() => {
      const stream = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await expect(stream).toEqualBindingsStream([
        BF.fromRecord({
          p: DF.namedNode('p1'),
        }),
        BF.fromRecord({
          p: DF.namedNode('p2'),
        }),
        BF.fromRecord({
          p: DF.namedNode('p3'),
        }),
      ]);
    });

    it('should emit metadata when cardinalityCountQueries is false', async() => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        false,
        true,
        0,
        false,

        {},
      );
      const stream = source.queryBindings(AF.createPattern(
        DF.namedNode('s'),
        DF.variable('p'),
        DF.namedNode('o'),
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await expect(stream).toEqualBindingsStream([
        BF.fromRecord({
          p: DF.namedNode('p1'),
        }),
        BF.fromRecord({
          p: DF.namedNode('p2'),
        }),
        BF.fromRecord({
          p: DF.namedNode('p3'),
        }),
      ]);
    });

    it('should emit metadata twice, and reuse from cache', async() => {
      const stream1 = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream1.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream1.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);

      const stream2 = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream2.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream2.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(3);
    });

    it('should not cache different queries', async() => {
      const stream1 = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream1.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream1.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);

      const stream2 = source.queryBindings(AF.createPattern(
        DF.namedNode(testUrl('s2')),
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream2.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream2.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(4);
    });

    it('should not cache if cache is disabled', async() => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        0,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      const stream1 = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream1.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream1.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);

      const stream2 = source.queryBindings(AF.createPattern(
        iriS,
        DF.variable('p'),
        iriO,
        DF.defaultGraph(),
      ), ctx);
      await expect(new Promise(resolve => stream2.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await stream2.toArray();

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(4);
    });

    it('should emit an error on server errors', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ `empty body` ]),
            ok: false,
            status: 500,
            statusText: 'Error!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray())
        .rejects.toThrow(new Error(`Invalid SPARQL endpoint response from ${url} (HTTP status 500):\nempty body`));
    });

    it('should fallback to backup URL on server 404', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          if (!(<string> action.input).includes('backup')) {
            return {
              headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
              body: Readable.from([ `empty body` ]),
              ok: false,
              status: 404,
              statusText: 'Error!',
            };
          }
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        `${url}backup`,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable(testUrl('p')), iriO, DF.defaultGraph()),
        ctx,
      )).toEqualBindingsStream([
        BF.fromRecord({}),
        BF.fromRecord({}),
        BF.fromRecord({}),
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(4);
      expect(logger.warn).toHaveBeenCalledWith(`Encountered a 404 when requesting ${url} according to the service description of ${url}backup. This is a server configuration issue. Retrying the current and modifying future requests to ${url}backup instead.`);
      expect((<any> source).url).toBe(`${url}backup`);
    });

    it('should not fallback to identical backup URL on server 404', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ `empty body` ]),
            ok: false,
            status: 404,
            statusText: 'Error!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray())
        .rejects.toThrow(new Error(`Invalid SPARQL endpoint response from ${url} (HTTP status 404):\nempty body`));
      expect(logger.warn).toHaveBeenCalledTimes(0);
      expect((<any> source).url).toBe(url);
    });

    it('should emit a warning error for unexpected undefs', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "notp": { "type": "uri" , "value": "p1" }
      },
      {
        "notp": { "type": "uri" , "value": "p2" }
      },
      {
        "notp": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable(testUrl('p')), iriO, DF.defaultGraph()),
        ctx,
      )).toEqualBindingsStream([
        BF.fromRecord({}),
        BF.fromRecord({}),
        BF.fromRecord({}),
      ]);
      expect(logger.warn).toHaveBeenCalledTimes(3);
      expect(logger.warn).toHaveBeenCalledWith(`The endpoint ${url} failed to provide a binding for ${testUrl('p')}.`);
    });

    it('should not emit an error for undef binding results for optionals', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p1" ]
  } ,
  "results": { 
    "bindings": [
      {
        "notp": { "type": "uri" , "value": "p1" }
      },
      {
        "notp": { "type": "uri" , "value": "p2" }
      },
      {
        "notp": { "type": "uri" , "value": "p3" },
        "p1": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10_000,
        true,
        true,
        0,
        false,

        {},
      );
      const stream = source.queryBindings(
        AF.createLeftJoin(
          AF.createPattern(iriS, DF.variable('p1'), iriO, DF.defaultGraph()),
          AF.createPattern(iriS, DF.variable('p2'), iriO, DF.defaultGraph()),
        ),
        ctx,
      );

      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },
          variables: [
            { variable: DF.variable('p1'), canBeUndef: false },
            { variable: DF.variable('p2'), canBeUndef: true },
          ],
        });
      await expect(stream).toEqualBindingsStream([
        BF.fromRecord({}),
        BF.fromRecord({}),
        BF.fromRecord({
          p1: DF.namedNode('p3'),
        }),
      ]);
    });

    it('should emit an error for an erroring stream', async() => {
      const thisMediator: any = {
        mediate() {
          const stream = new PassThrough();
          stream._read = () => setImmediate(() => stream.emit('error', new Error('Some stream error')));
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: stream,
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source
        .queryBindings(
          AF.createPattern(iriS, DF.variable('p'), iriO, DF.defaultGraph()),
          ctx,
        ).toArray())
        .rejects.toThrow(new Error('Some stream error'));
    });

    it('should emit metadata with infinity count for invalid count results', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "notanint" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      const stream = source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      );
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
    });

    it('should emit metadata with infinity count for missing count results', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.init.body.toString();
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "nocount": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      const stream = source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      );
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),

          cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
    });

    it('should allow multiple read calls on query bindings', () => {
      const data = source.queryBindings(
        AF.createPattern(DF.namedNode('http://ex'), DF.namedNode(''), DF.variable('o')),
        ctx,
      );
      const r1 = data.read();
      const r2 = data.read();
      expect(r1).toBeNull();
      expect(r2).toBeNull();
    });

    it('should return data for HTTP GET requests', async() => {
      const thisMediator: any = {
        mediate(action: any) {
          const query = action.input;
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": { 
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": { 
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        true,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(AF.createPattern(iriS, DF.variable('p'), iriO), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);
    });

    it('should perform HTTP GET request when url length is below forceGetIfUrlLengthBelow', async() => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        300,
        false,

        {},
      );

      await expect(source.queryBindings(AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o')), ctx))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: contextWithAbortSignal(ctx),
        init: {
          headers: expect.anything(),
          method: 'GET',
        },
        input: `${url}?query=SELECT%20(%20COUNT(%20*%20)%20AS%20%3Fcount%20)%20WHERE%20%7B%20%3Cs%3E%20%3Fp%20%3Co%3E%20.%20%7D`,
      });
    });

    describe('when acceptPost is defined', () => {
      let getSource: (arg0: string[]) => QuerySourceSparql;
      let operationIn: Algebra.Operation;
      let expectedResult: RDF.Bindings[];

      beforeEach(() => {
        getSource = (acceptPost: string[]) => new QuerySourceSparql(
          url,
          url,
          ctx,
          mediatorHttp,
          mediatorQuerySerialize,
          'values',
          DF,
          AF,
          BF,
          false,
          64,
          10,
          true,
          true,
          0,
          false,

          { postAccepted: acceptPost },
        );
        operationIn = AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o'));
        expectedResult = [
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ];
      });

      it('should perform an url encoded HTTP POST request when acceptPost includes the url-encoded type', async() => {
        source = getSource([ 'application/x-www-form-urlencoded', 'application/sparql-query' ]);

        await expect(source.queryBindings(operationIn, ctx)).toEqualBindingsStream(expectedResult);

        expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
        expect(mediatorHttp.mediate).toHaveBeenCalledWith({
          context: contextWithAbortSignal(ctx),
          init: {
            body: new URLSearchParams({ query: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }' }),
            headers: expect.anything(),
            method: 'POST',
          },
          input: url,
        });
      });

      it('should perform a direct HTTP POST request when acceptPost doesn\'t include the url-encoded type', async() => {
        source = getSource([ 'application/sparql-query' ]);

        await expect(source.queryBindings(operationIn, ctx)).toEqualBindingsStream(expectedResult);

        expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
        expect(mediatorHttp.mediate).toHaveBeenCalledWith({
          context: contextWithAbortSignal(ctx),
          init: {
            body: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }',
            headers: expect.anything(),
            method: 'POST',
          },
          input: url,
        });
      });
    });

    describe('when the endpoint restricts the ways of sending a query', () => {
      const countQuery = 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }';
      let operationIn: Algebra.Operation;

      function getSource(
        allowedRequestMethods: IEndpointRestriction['allowedRequestMethods'],
        metadata: Record<string, any> = {},
        forceGetIfUrlLengthBelow = 0,
      ): QuerySourceSparql {
        return new QuerySourceSparql(
          url,
          url,
          ctx,
          mediatorHttp,
          mediatorQuerySerialize,
          'values',
          DF,
          AF,
          BF,
          false,
          64,
          10,
          true,
          true,
          forceGetIfUrlLengthBelow,
          false,
          { ...metadata, restrictions: [{ type: 'requestMethod', allowedRequestMethods }]},
        );
      }

      beforeEach(() => {
        Object.assign(logger, { info: jest.fn() });
        operationIn = AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o'));
      });

      it('should send queries with GET to an endpoint that only accepts GET', async() => {
        source = getSource([ 'get' ]);

        await expect(source.queryBindings(operationIn, ctx).toArray()).resolves.toHaveLength(3);

        expect(mediatorHttp.mediate).toHaveBeenCalledWith(expect.objectContaining({
          input: `${url}?query=${encodeURIComponent(countQuery)}`,
          init: expect.objectContaining({ method: 'GET' }),
        }));
        for (const [ action ] of mediatorHttp.mediate.mock.calls) {
          expect(action.init.method).toBe('GET');
        }
        expect(logger.info).toHaveBeenCalledWith(
          `Sending queries to ${url} in a way that its request method restrictions allow`,
          {
            preferred: { method: 'POST', directPost: false, forceGetIfUrlLengthBelow: 0 },
            used: { method: 'GET', directPost: false, forceGetIfUrlLengthBelow: 0 },
          },
        );
      });

      it('should send queries as the body of a POST to an endpoint that only accepts that', async() => {
        source = getSource([ 'directPost' ]);

        await expect(source.queryBindings(operationIn, ctx).toArray()).resolves.toHaveLength(3);

        expect(mediatorHttp.mediate).toHaveBeenCalledWith(expect.objectContaining({
          input: url,
          init: expect.objectContaining({ method: 'POST', body: countQuery }),
        }));
      });

      it('should use URL-encoded POST instead of HTTP QUERY if only that is allowed', async() => {
        source = getSource([ 'urlEncodedPost' ], { queryAccepted: [ 'application/sparql-query' ]});

        await expect(source.queryBindings(operationIn, ctx).toArray()).resolves.toHaveLength(3);

        expect(mediatorHttp.mediate).toHaveBeenCalledWith(expect.objectContaining({
          input: url,
          init: expect.objectContaining({ method: 'POST', body: new URLSearchParams({ query: countQuery }) }),
        }));
      });

      it('should not send short queries with GET to an endpoint that does not accept GET', async() => {
        source = getSource([ 'urlEncodedPost' ], {}, 1_000);

        await expect(source.queryBindings(operationIn, ctx).toArray()).resolves.toHaveLength(3);

        for (const [ action ] of mediatorHttp.mediate.mock.calls) {
          expect(action.init.method).toBe('POST');
        }
        expect(logger.info).toHaveBeenCalledWith(expect.anything(), {
          preferred: { method: 'POST', directPost: false, forceGetIfUrlLengthBelow: 1_000 },
          used: { method: 'POST', directPost: false, forceGetIfUrlLengthBelow: 0 },
        });
      });

      it('should not log anything if the preferred way is allowed', async() => {
        source = getSource([ 'get', 'urlEncodedPost' ]);

        await expect(source.queryBindings(operationIn, ctx).toArray()).resolves.toHaveLength(3);

        expect(logger.info).not.toHaveBeenCalled();
      });
    });

    describe('getQueryRequestOptions', () => {
      const urlEncodedPost = { method: <const> 'POST', directPost: false, forceGetIfUrlLengthBelow: 600 };
      const directPost = { method: <const> 'POST', directPost: true, forceGetIfUrlLengthBelow: 600 };
      const forcedGet = { method: <const> 'GET', directPost: false, forceGetIfUrlLengthBelow: 600 };
      const query = { method: <const> 'QUERY', directPost: false, forceGetIfUrlLengthBelow: 600 };
      const allowing = (...allowedRequestMethods: IEndpointRestriction['allowedRequestMethods'][]):
      IEndpointRestriction[] => allowedRequestMethods
        .map(methods => ({ type: 'requestMethod', allowedRequestMethods: methods }));

      it('should keep the preferred way without request method restrictions', () => {
        expect(QuerySourceSparql.getQueryRequestOptions([], urlEncodedPost)).toBe(urlEncodedPost);
        expect(QuerySourceSparql.getQueryRequestOptions([
          { type: 'rate', maxValue: 1, windowDuration: 1_000 },
          { type: 'requestMethod' },
        ], urlEncodedPost)).toBe(urlEncodedPost);
      });

      it('should keep the preferred way if no known way is allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'other' ]), urlEncodedPost)).toBe(urlEncodedPost);
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get' ], [ 'directPost' ]), urlEncodedPost))
          .toBe(urlEncodedPost);
      });

      it('should keep the preferred way if it is allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get', 'urlEncodedPost' ]), urlEncodedPost))
          .toEqual(urlEncodedPost);
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get', 'directPost' ]), directPost))
          .toEqual(directPost);
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get' ]), forcedGet)).toBe(forcedGet);
      });

      it('should only send short queries with GET if GET is allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'urlEncodedPost' ]), urlEncodedPost))
          .toEqual({ ...urlEncodedPost, forceGetIfUrlLengthBelow: 0 });
      });

      it('should use the other kind of POST if only that is allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get', 'directPost' ]), urlEncodedPost))
          .toEqual(directPost);
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'urlEncodedPost' ]), directPost))
          .toEqual({ ...urlEncodedPost, forceGetIfUrlLengthBelow: 0 });
      });

      it('should use POST instead of a forced GET or HTTP QUERY that is not allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'urlEncodedPost', 'other' ]), forcedGet))
          .toEqual({ ...urlEncodedPost, forceGetIfUrlLengthBelow: 0 });
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get', 'urlEncodedPost' ]), query))
          .toEqual(urlEncodedPost);
      });

      it('should use GET if no kind of POST is allowed', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get' ]), urlEncodedPost)).toEqual(forcedGet);
        expect(QuerySourceSparql.getQueryRequestOptions(allowing([ 'get', 'other' ]), query))
          .toEqual({ ...query, method: 'GET' });
      });

      it('should only use the ways that every restriction allows', () => {
        expect(QuerySourceSparql.getQueryRequestOptions(
          allowing([ 'get', 'urlEncodedPost' ], [ 'get', 'directPost' ]),
          urlEncodedPost,
        )).toEqual(forcedGet);
      });
    });

    describe('when queryAccepted is defined', () => {
      let getSource: (queryAccepted: string[], httpMediator?: any) => QuerySourceSparql;
      let operationIn: Algebra.Operation;
      let expectedResult: RDF.Bindings[];

      beforeEach(() => {
        getSource = (queryAccepted: string[], httpMediator: any = mediatorHttp) => new QuerySourceSparql(
          url,
          url,
          ctx,
          httpMediator,
          mediatorQuerySerialize,
          'values',
          DF,
          AF,
          BF,
          false,
          64,
          10,
          true,
          true,
          0,
          false,

          { queryAccepted },
        );
        operationIn = AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o'));
        expectedResult = [
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ];
      });

      it('should perform an HTTP QUERY request when queryAccepted includes application/sparql-query', async() => {
        source = getSource([ 'application/sparql-query' ]);

        const stream = source.queryBindings(operationIn, ctx);
        await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toBeDefined();
        await expect(stream).toEqualBindingsStream(expectedResult);

        expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
        expect(mediatorHttp.mediate).toHaveBeenCalledWith({
          context: contextWithAbortSignal(ctx),
          init: {
            body: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }',
            headers: expect.anything(),
            method: 'QUERY',
          },
          input: url,
        });
      });

      it('should perform an HTTP POST request when queryAccepted excludes application/sparql-query', async() => {
        source = getSource([ 'application/graphql-query' ]);

        const stream = source.queryBindings(operationIn, ctx);
        await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toBeDefined();
        await expect(stream).toEqualBindingsStream(expectedResult);

        expect(mediatorHttp.mediate).toHaveBeenCalledTimes(2);
        expect(mediatorHttp.mediate).toHaveBeenCalledWith({
          context: contextWithAbortSignal(ctx),
          init: {
            body: new URLSearchParams({ query: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }' }),
            headers: expect.anything(),
            method: 'POST',
          },
          input: url,
        });
      });

      it('should fall back to POST when the endpoint rejects an HTTP QUERY request', async() => {
        const thisMediator: any = {
          mediate: jest.fn((action: any) => {
            if (action.init.method === 'QUERY') {
              return {
                headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
                body: Readable.from([ `empty body` ]),
                ok: false,
                status: 405,
                statusText: 'Method Not Allowed',
              };
            }
            return mediatorHttp.mediate(action);
          }),
        };
        source = getSource([ 'application/sparql-query' ], thisMediator);

        const stream = source.queryBindings(operationIn, ctx);
        await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toBeDefined();
        await expect(stream).toEqualBindingsStream(expectedResult);

        expect(logger.warn).toHaveBeenCalledWith(`Encountered a 405 for an HTTP QUERY request to ${url}, even though it advertises support for it via the Accept-Query header. Retrying the current and modifying future requests to use POST instead.`);

        // The count query is attempted over QUERY, rejected, and retried over POST,
        // after which the bindings query goes over POST straight away.
        expect(thisMediator.mediate).toHaveBeenCalledTimes(3);
        expect(thisMediator.mediate).toHaveBeenNthCalledWith(1, expect.objectContaining({
          init: expect.objectContaining({
            body: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }',
            method: 'QUERY',
          }),
        }));
        expect(thisMediator.mediate).toHaveBeenNthCalledWith(2, expect.objectContaining({
          init: expect.objectContaining({
            body: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }',
            method: 'POST',
          }),
        }));
        expect(thisMediator.mediate).toHaveBeenNthCalledWith(3, expect.objectContaining({
          init: expect.objectContaining({ method: 'POST' }),
        }));
      });

      it('should fall back to POST when the endpoint does not implement HTTP QUERY', async() => {
        const thisMediator: any = {
          mediate: jest.fn((action: any) => {
            if (action.init.method === 'QUERY') {
              return {
                headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
                body: Readable.from([ `empty body` ]),
                ok: false,
                status: 501,
                statusText: 'Not Implemented',
              };
            }
            return mediatorHttp.mediate(action);
          }),
        };
        source = getSource([ 'application/sparql-query' ], thisMediator);

        const stream = source.queryBindings(operationIn, ctx);
        await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toBeDefined();
        await expect(stream).toEqualBindingsStream(expectedResult);

        expect(thisMediator.mediate).toHaveBeenCalledTimes(3);
      });
    });

    it('should return data when joining bindings', async() => {
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
        {
          joinBindings: {
            bindings: new ArrayIterator<RDF.Bindings>([], { autoStart: false }),
            metadata: <any> { variables: []},
          },
        },
      ))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);
      expect(lastQuery).toBe(`query=SELECT+%28+COUNT%28+*+%29+AS+%3Fcount+%29+WHERE+%7B+VALUES%28+%29%7B+%7D+%3Chttps%3A%2F%2Fex%2Fs%3E+%3Fp+%3Chttps%3A%2F%2Fex%2Fo%3E+.+%7D`);

      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: contextWithAbortSignal(ctx),
        init: {
          body: new URLSearchParams({ query: `SELECT ( COUNT( * ) AS ?count ) WHERE { VALUES( ){ } <${testUrl('s')}> ?p <${testUrl('o')}> . }` }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('ignores queryString for joinBindings', async() => {
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx.set(KeysInitQuery.queryString, 'abc'), // This must be ignored
        {
          joinBindings: {
            bindings: new ArrayIterator<RDF.Bindings>([], { autoStart: false }),
            metadata: <any> { variables: []},
          },
        },
      ))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);
      expect(lastQuery).toBe(`query=SELECT+%28+COUNT%28+*+%29+AS+%3Fcount+%29+WHERE+%7B+VALUES%28+%29%7B+%7D+%3Chttps%3A%2F%2Fex%2Fs%3E+%3Fp+%3Chttps%3A%2F%2Fex%2Fo%3E+.+%7D`);

      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: contextWithAbortSignal(ctx.set(KeysInitQuery.queryString, 'abc')),
        init: {
          body: new URLSearchParams({ query: `SELECT ( COUNT( * ) AS ?count ) WHERE { VALUES( ){ } <${testUrl('s')}> ?p <${testUrl('o')}> . }` }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should emit an error if an error occurs when joining bindings', async() => {
      const stream = new PassThrough();
      stream._read = () => setImmediate(() => stream.emit('error', new Error('Some stream error')));
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
        {
          joinBindings: {
            bindings: wrap(stream),
            metadata: <any> { variables: []},
          },
        },
      ).toArray()).rejects.toThrow(`Some stream error`);
    });

    it('should emit metadata if an error occurs when joining bindings', async() => {
      const stream = new PassThrough();
      stream._read = () => setImmediate(() => stream.emit('error', new Error('Some stream error')));
      const ret = source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
        {
          joinBindings: {
            bindings: wrap(stream),
            metadata: <any> { variables: []},
          },
        },
      );
      await expect(new Promise(resolve => ret.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },

          variables: [],
        });
    });

    it.each([
      [ 'without', false ],
      [ 'with', true ],
    ])('should abort the count request on timeout %s an existing abort signal', async(_, withExisting) => {
      jest.useFakeTimers();
      const existingAbortController = new AbortController();
      let countContext: IActionContext | undefined;
      const thisMediator: any = {
        mediate(action: any) {
          countContext = action.context;
          return new Promise(() => {
            // Never resolve, like a hanging count query
          });
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        false,
        0,
        false,
        {},
      );
      const queryContext = withExisting ? ctx.set(KeysHttp.httpAbortSignal, existingAbortController.signal) : ctx;
      const stream = source.queryBindings(AF.createPattern(iriS, DF.variable('p'), iriO), queryContext);
      const metadata = new Promise(resolve => stream.getProperty('metadata', resolve));
      await jest.advanceTimersByTimeAsync(0);
      const signal = countContext!.get(KeysHttp.httpAbortSignal)!;
      expect(signal.aborted).toBeFalsy();

      await jest.advanceTimersByTimeAsync(10);
      await expect(metadata).resolves.toMatchObject({
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
      });
      expect(signal.aborted).toBeTruthy();
      expect(existingAbortController.signal.aborted).toBeFalsy();
      jest.useRealTimers();
    });

    it('should abort the count request when an existing abort signal is aborted', async() => {
      const existingAbortController = new AbortController();
      let countContext: IActionContext | undefined;
      const thisMediator: any = {
        mediate(action: any) {
          countContext = action.context;
          return new Promise(() => {
            // Never resolve, like a hanging count query
          });
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10_000,
        true,
        false,
        0,
        false,
        {},
      );
      source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx.set(KeysHttp.httpAbortSignal, existingAbortController.signal),
      );
      await new Promise(resolve => setImmediate(resolve));
      const signal = countContext!.get(KeysHttp.httpAbortSignal)!;
      expect(signal.aborted).toBeFalsy();
      existingAbortController.abort();
      expect(signal.aborted).toBeTruthy();
    });

    it('should emit metadata with infinity count with timeout', async() => {
      jest.useFakeTimers();

      const thisMediator: any = {
        mediate(action: any) {
          return new Promise((resolve) => {
            setTimeout(() => {
              resolve(mediatorHttp.mediate(action));
            }, 1_000);
            jest.runAllTimers();
          });
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      const stream = source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      );
      await expect(new Promise((resolve) => {
        stream.getProperty('metadata', resolve);
      })).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });

      jest.useRealTimers();
    });

    it('should pass the original queryString if defined', async() => {
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx.set(KeysInitQuery.queryString, 'abc'),
      ))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: ctx.set(KeysInitQuery.queryString, 'abc'),
        init: {
          body: new URLSearchParams({ query: 'abc' }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should prefer the equivalent query string of the operation over the queryString', async() => {
      await expect(source.queryBindings(
        assignOperationEquivalentQueryString(AF.createPattern(iriS, DF.variable('p'), iriO), 'equivalent'),
        ctx.set(KeysInitQuery.queryString, 'abc'),
      )).toEqualBindingsStream([
        BF.fromRecord({ p: DF.namedNode('p1') }),
        BF.fromRecord({ p: DF.namedNode('p2') }),
        BF.fromRecord({ p: DF.namedNode('p3') }),
      ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: ctx.set(KeysInitQuery.queryString, 'abc'),
        init: {
          body: new URLSearchParams({ query: 'equivalent' }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should not pass the original queryString if queryFormat is not sparql', async() => {
      await expect(source.queryBindings(
        AF.createPattern(DF.namedNode('s'), DF.variable('p'), DF.namedNode('o')),
        ctx
          .set(KeysInitQuery.queryString, 'abc')
          .set(KeysInitQuery.queryFormat, { language: 'graphql', version: '1.0' }),
      ))
        .toEqualBindingsStream([
          BF.fromRecord({
            p: DF.namedNode('p1'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p2'),
          }),
          BF.fromRecord({
            p: DF.namedNode('p3'),
          }),
        ]);

      expect(mediatorHttp.mediate).toHaveBeenCalledWith({
        context: contextWithAbortSignal(ctx
          .set(KeysInitQuery.queryString, 'abc')
          .set(KeysInitQuery.queryFormat, { language: 'graphql', version: '1.0' })),
        init: {
          body: new URLSearchParams({ query: 'SELECT ( COUNT( * ) AS ?count ) WHERE { <s> ?p <o> . }' }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should emit an for an unknown in-band version', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ `{
  "head": { "vars": [ "p" ], "version": "1.2-unknown"
  } ,
  "results": {
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
            status: 200,
            statusText: 'Ok!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray())
        .rejects.toThrow(new Error(`Detected unsupported version: 1.2-unknown`));
    });

    it('should not emit an for an unknown in-band version when parseUnsupportedVersions is true', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ `{
  "head": { "vars": [ "p" ], "version": "1.2-unknown"
  } ,
  "results": {
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
            status: 200,
            statusText: 'Ok!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        true,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray()).resolves.toHaveLength(3);
    });

    it('should emit an for an unknown out-of-band version', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json; version=1.2-unknown' }),
            body: Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": {
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
            status: 200,
            statusText: 'Ok!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray())
        .rejects.toThrow(new Error(`Detected unsupported version as media type parameter: 1.2-unknown`));
    });

    it('should not emit an for an unknown out-of-band version when parseUnsupportedVersions is true', async() => {
      const thisMediator: any = {
        mediate() {
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json; version=1.2-unknown' }),
            body: Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "results": {
    "bindings": [
      {
        "p": { "type": "uri" , "value": "p1" }
      },
      {
        "p": { "type": "uri" , "value": "p2" }
      },
      {
        "p": { "type": "uri" , "value": "p3" }
      }
    ]
  }
}` ]),
            ok: true,
            status: 200,
            statusText: 'Ok!',
          };
        },
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        true,

        {},
      );
      await expect(source.queryBindings(
        AF.createPattern(iriS, DF.variable('p'), iriO),
        ctx,
      ).toArray()).resolves.toHaveLength(3);
    });
  });

  describe('queryQuads', () => {
    it('should return data', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'text/turtle' }),
          body: Readable.from([ `<s1> <p1> <o1>. <s2> <p2> <o2>.` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await expect(source.queryQuads(
        AF.createConstruct(AF.createPattern(iriS, DF.variable('p'), iriO), []),
        ctx,
      ).toArray()).resolves
        .toBeRdfIsomorphic([
          DF.quad(DF.namedNode('s1'), DF.namedNode('p1'), DF.namedNode('o1')),
          DF.quad(DF.namedNode('s2'), DF.namedNode('p2'), DF.namedNode('o2')),
        ]);

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx,
        init: {
          body: new URLSearchParams({ query: `CONSTRUCT { } WHERE { <${testUrl('s')}> ?p <${testUrl('o')}> . }` }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should emit metadata', async() => {
      const thisMediator: any = {
        mediate: jest.fn((action: any) => {
          const query = action.init.body.toString();
          lastQuery = query;
          return {
            headers: new Headers({ 'Content-Type': isCountQuery(query) ?
              'application/sparql-results+json' :
              'text/turtle' }),
            body: isCountQuery(query) ?
              Readable.from([ `{
  "head": { "vars": [ "count" ]
  } ,
  "results": {
    "bindings": [
      {
        "count": { "type": "literal" , "value": "3" }
      }
    ]
  }
}` ]) :
              Readable.from([ `<s1> <p1> <o1>. <s2> <p2> <o2>.` ]),
            ok: true,
          };
        }),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10_000,
        true,
        true,
        0,
        false,

        {},
      );

      const stream = source.queryQuads(
        AF.createConstruct(AF.createPattern(iriS, DF.variable('p'), iriO), []),
        ctx,
      );
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves
        .toEqual({
          state: expect.any(MetadataValidationState),
          cardinality: { type: 'exact', value: 3, dataset: url },

          variables: [
            { variable: DF.variable('p'), canBeUndef: false },
          ],
        });
      await expect(stream.toArray()).resolves.toBeRdfIsomorphic([
        DF.quad(DF.namedNode('s1'), DF.namedNode('p1'), DF.namedNode('o1')),
        DF.quad(DF.namedNode('s2'), DF.namedNode('p2'), DF.namedNode('o2')),
      ]);
    });

    it('should pass the original queryString if defined', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'text/turtle' }),
          body: Readable.from([ `<s1> <p1> <o1>. <s2> <p2> <o2>.` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await expect(source.queryQuads(
        AF.createConstruct(AF.createPattern(iriS, DF.variable('p'), iriO), []),
        ctx.set(KeysInitQuery.queryString, 'abc'),
      ).toArray()).resolves
        .toBeRdfIsomorphic([
          DF.quad(DF.namedNode('s1'), DF.namedNode('p1'), DF.namedNode('o1')),
          DF.quad(DF.namedNode('s2'), DF.namedNode('p2'), DF.namedNode('o2')),
        ]);

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx.set(KeysInitQuery.queryString, 'abc'),
        init: {
          body: new URLSearchParams({ query: 'abc' }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });
  });

  describe('getQueryStringAsIs', () => {
    const operation = AF.createPattern(iriS, DF.variable('p'), iriO);
    const contextQueryString = new ActionContext().set(KeysInitQuery.queryString, 'abc');

    it('should return the equivalent query string of the operation', () => {
      expect(QuerySourceSparql.getQueryStringAsIs(
        assignOperationEquivalentQueryString(operation, 'equivalent'),
        contextQueryString,
      )).toBe('equivalent');
    });

    it('should fall back to the queryString without a query format', () => {
      expect(QuerySourceSparql.getQueryStringAsIs(operation, contextQueryString)).toBe('abc');
    });

    it('should fall back to the queryString for a SPARQL query format', () => {
      expect(QuerySourceSparql.getQueryStringAsIs(
        operation,
        contextQueryString.set(KeysInitQuery.queryFormat, { language: 'sparql', version: '1.1' }),
      )).toBe('abc');
    });

    it('should not fall back to the queryString for a non-SPARQL query format', () => {
      expect(QuerySourceSparql.getQueryStringAsIs(
        operation,
        contextQueryString.set(KeysInitQuery.queryFormat, { language: 'graphql', version: '1.0' }),
      )).toBeUndefined();
    });
  });

  describe('queryBoolean', () => {
    it('should return data', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
          body: Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "boolean": true
}` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await expect(source.queryBoolean(
        AF.createAsk(AF.createPattern(iriS, DF.variable('p'), iriO)),
        ctx,
      )).resolves.toBe(true);

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx,
        init: {
          body: new URLSearchParams({ query: `ASK WHERE { <${testUrl('s')}> ?p <${testUrl('o')}> . }` }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should pass the original queryString if defined', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
          body: Readable.from([ `{
  "head": { "vars": [ "p" ]
  } ,
  "boolean": true
}` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await expect(source.queryBoolean(
        AF.createAsk(AF.createPattern(iriS, DF.variable('p'), iriO)),
        ctx.set(KeysInitQuery.queryString, 'abc'),
      )).resolves.toBe(true);

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx.set(KeysInitQuery.queryString, 'abc'),
        init: {
          body: new URLSearchParams({ query: 'abc' }),
          headers: expect.anything(),
          method: 'POST',
        },
        input: url,
      });
    });

    it('should shortcut to true if operation uses property features', async() => {
      jest.spyOn(source, 'operationUsesPropertyFeatures').mockReturnValue(true);
      jest.spyOn((<any>source).endpointFetcher, 'fetchAsk');
      await expect(source.queryBoolean(AF.createAsk(AF.createNop()), ctx)).resolves.toBeTruthy();
      expect((<any>source).endpointFetcher.fetchAsk).not.toHaveBeenCalled();
    });
  });

  describe('queryVoid', () => {
    it('should return data', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
          body: Readable.from([ `OK` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await source.queryVoid(
        AF.createDrop(iriS),
        ctx,
      );

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx,
        init: {
          body: `DROP GRAPH <${testUrl('s')}>`,
          headers: {
            'content-type': 'application/sparql-update',
          },
          method: 'POST',
          signal: expect.anything(),
        },
        input: url,
      });
    });

    it('should pass the original queryString if defined', async() => {
      const thisMediator: any = {
        mediate: jest.fn(() => ({
          headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
          body: Readable.from([ `OK` ]),
          ok: true,
        })),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        thisMediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        {},
      );

      await source.queryVoid(
        AF.createDrop(iriS),
        ctx.set(KeysInitQuery.queryString, 'abc'),
      );

      expect(thisMediator.mediate).toHaveBeenCalledWith({
        context: ctx.set(KeysInitQuery.queryString, 'abc'),
        init: {
          body: 'abc',
          headers: {
            'content-type': 'application/sparql-update',
          },
          method: 'POST',
          signal: expect.anything(),
        },
        input: url,
      });
    });
  });

  describe('request contexts', () => {
    const keyUser = new ActionContextKey<string>('user');
    const pattern = AF.createPattern(DF.variable('s'), iriP, DF.variable('p'), DF.defaultGraph());
    let contexts: IActionContext[];
    let mediatorHttpUser: any;
    let respond: (action: any, requestIndex: number) => any;

    // Creates a source that is created with the given context, and answers with the user of each request's context.
    function createSource(context: IActionContext, urlBackup = url): QuerySourceSparql {
      return new QuerySourceSparql(
        url,
        urlBackup,
        context,
        mediatorHttpUser,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        false,
        false,
        0,
        false,
        {},
      );
    }

    // Answers a request with the user of its context
    function respondWithUser(action: any): any {
      const user = action.context.get(keyUser) ?? 'anonymous';
      const results = action.init.body.toString().includes('ASK') ?
        `{ "head": {}, "boolean": ${user !== 'anonymous'} }` :
        `{ "head": { "vars": [ "p" ] }, "results": { "bindings": [ { "p": { "type": "literal", "value": "${user}" } } ] } }`;
      return {
        headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
        body: Readable.from([ results ]),
        ok: true,
        status: 200,
      };
    }

    beforeEach(() => {
      contexts = [];
      respond = respondWithUser;
      mediatorHttpUser = {
        mediate: jest.fn(async(action: any) => {
          const requestIndex = contexts.push(action.context);
          // Let other requests start before this one ends
          await new Promise(resolve => setImmediate(resolve));
          return respond(action, requestIndex);
        }),
      };
    });

    it('should send bindings requests with the context of the call, not of the source creation', async() => {
      source = createSource(ctx.set(keyUser, 'first'));
      await expect(source.queryBindings(pattern, ctx)).toEqualBindingsStream([
        BF.fromRecord({ p: DF.literal('anonymous') }),
      ]);
      expect(contexts).toEqual([ ctx ]);
    });

    it('should send quads requests with the context of the call, not of the source creation', async() => {
      respond = () => ({
        headers: new Headers({ 'Content-Type': 'text/turtle' }),
        body: Readable.from([ '<ex:s> <ex:p> <ex:o>.' ]),
        ok: true,
        status: 200,
      });
      source = createSource(ctx.set(keyUser, 'first'));
      await expect(source.queryQuads(AF.createConstruct(pattern, [ pattern ]), ctx).toArray())
        .resolves.toHaveLength(1);
      expect(contexts).toEqual([ ctx ]);
    });

    it('should send boolean requests with the context of the call, not of the source creation', async() => {
      source = createSource(ctx.set(keyUser, 'first'));
      await expect(source.queryBoolean(AF.createAsk(pattern), ctx)).resolves.toBe(false);
      expect(contexts).toEqual([ ctx ]);
    });

    it('should send void requests with the context of the call, not of the source creation', async() => {
      respond = () => ({ headers: new Headers(), body: Readable.from([ '' ]), ok: true, status: 200 });
      source = createSource(ctx.set(keyUser, 'first'));
      await source.queryVoid(AF.createDeleteInsert(undefined, [ pattern ]), ctx);
      expect(contexts).toEqual([ ctx ]);
    });

    it('should send the requests of concurrent calls with their own context', async() => {
      source = createSource(ctx);
      const ctxA = ctx.set(keyUser, 'A');
      const ctxB = ctx.set(keyUser, 'B');
      await Promise.all([
        expect(source.queryBindings(pattern, ctxA)).toEqualBindingsStream([ BF.fromRecord({ p: DF.literal('A') }) ]),
        expect(source.queryBindings(pattern, ctxB)).toEqualBindingsStream([ BF.fromRecord({ p: DF.literal('B') }) ]),
        expect(source.queryBoolean(AF.createAsk(pattern), ctxA)).resolves.toBe(true),
        expect(source.queryBoolean(AF.createAsk(pattern), ctx)).resolves.toBe(false),
      ]);
      expect(contexts).toHaveLength(4);
    });

    it('should retry concurrent calls on the backup URL with their own context', async() => {
      source = createSource(ctx, `${url}backup`);
      const ctxA = ctx.set(keyUser, 'A');
      const ctxB = ctx.set(keyUser, 'B');
      // Let the first request fail, while the second one is still pending
      respond = (action: any, requestIndex: number) => requestIndex === 1 ?
          { headers: new Headers(), body: Readable.from([ 'not found' ]), ok: false, status: 404 } :
        respondWithUser(action);
      await Promise.all([
        expect(source.queryBindings(pattern, ctxA)).toEqualBindingsStream([ BF.fromRecord({ p: DF.literal('A') }) ]),
        expect(source.queryBindings(pattern, ctxB)).toEqualBindingsStream([ BF.fromRecord({ p: DF.literal('B') }) ]),
      ]);
      expect(contexts).toEqual([ ctxA, ctxB, ctxA ]);
      expect(mediatorHttpUser.mediate.mock.calls.map((call: any) => call[0].input))
        .toEqual([ url, url, `${url}backup` ]);
    });
  });

  describe('addBindingsToOperation', () => {
    it('should handle an empty stream for values', async() => {
      await expect(QuerySourceSparql.addBindingsToOperation(AF, 'values', AF.createNop(), {
        bindings: new ArrayIterator<RDF.Bindings>([], { autoStart: false }),
        metadata: <any> { variables: []},
      })).resolves.toEqual(AF.createJoin([
        AF.createValues([], []),
        AF.createNop(),
      ]));
    });

    it('should handle a non-empty stream for values', async() => {
      await expect(QuerySourceSparql.addBindingsToOperation(AF, 'values', AF.createNop(), {
        bindings: new ArrayIterator<RDF.Bindings>([
          BF.fromRecord({ a: DF.namedNode('a1') }),
          BF.fromRecord({ a: DF.namedNode('a2') }),
        ], { autoStart: false }),
        metadata: <any> { variables: [
          { variable: DF.variable('a'), canBeUndef: false },
        ]},
      })).resolves.toEqual(AF.createJoin([
        AF.createValues([ DF.variable('a') ], [
          { a: DF.namedNode('a1') },
          { a: DF.namedNode('a2') },
        ]),
        AF.createNop(),
      ]));
    });

    it('should throw on union', async() => {
      await expect(QuerySourceSparql.addBindingsToOperation(AF, 'union', AF.createNop(), {
        bindings: new ArrayIterator<RDF.Bindings>([], { autoStart: false }),
        metadata: <any> { variables: []},
      })).rejects.toThrow(`Not implemented yet: "union" case`);
    });

    it('should throw on filter', async() => {
      await expect(QuerySourceSparql.addBindingsToOperation(AF, 'filter', AF.createNop(), {
        bindings: new ArrayIterator<RDF.Bindings>([], { autoStart: false }),
        metadata: <any> { variables: []},
      })).rejects.toThrow(`Not implemented yet: "filter" case`);
    });
  });

  describe('getOperationUndefs', () => {
    it('should be empty for a triple pattern', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createPattern(iriS, DF.variable('p'), iriO),
      )).toEqual([]);
    });

    it('should handle a left join', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createLeftJoin(
          AF.createPattern(iriS, DF.variable('p'), iriO),
          AF.createPattern(iriS, DF.variable('p'), iriO),
        ),
      )).toEqual([]);
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createLeftJoin(
          AF.createPattern(iriS, DF.variable('p1'), iriO),
          AF.createPattern(iriS, DF.variable('p2'), iriO),
        ),
      )).toEqual([ DF.variable('p2') ]);
    });

    it('should handle a nested left join', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createProject(
          AF.createLeftJoin(
            AF.createPattern(iriS, DF.variable('p1'), iriO),
            AF.createPattern(iriS, DF.variable('p2'), iriO),
          ),
          [],
        ),
      )).toEqual([ DF.variable('p2') ]);
    });

    it('should handle values with undefs', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createValues(
          [ DF.variable('v'), DF.variable('w') ],
          [
            { v: DF.namedNode('v1') },
            { v: DF.namedNode('v2'), w: DF.namedNode('w2') },
          ],
        ),
      )).toEqual([ DF.variable('w') ]);
    });

    it('should handle values without undefs', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createValues(
          [ DF.variable('v'), DF.variable('w') ],
          [
            { v: DF.namedNode('v1'), w: DF.namedNode('w1') },
            { v: DF.namedNode('v2'), w: DF.namedNode('w2') },
          ],
        ),
      )).toEqual([]);
    });

    it('should handle union without equal variables', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createUnion(
          [
            AF.createPattern(DF.variable('s'), DF.variable('p1'), iriO),
            AF.createPattern(DF.variable('s'), DF.variable('p2'), iriO),
          ],
        ),
      )).toEqual([ DF.variable('p1'), DF.variable('p2') ]);
    });

    it('should handle union with equal variables', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createUnion(
          [
            AF.createPattern(DF.variable('s'), DF.variable('p'), iriO),
            AF.createPattern(DF.variable('s'), DF.variable('p'), iriO),
          ],
        ),
      )).toEqual([]);
    });

    it('should handle union with equal variables but an inner with undefs', () => {
      expect(QuerySourceSparql.getOperationUndefs(
        AF.createUnion(
          [
            AF.createPattern(DF.variable('p'), DF.variable('p1'), iriO),
            AF.createLeftJoin(
              AF.createPattern(iriS, DF.variable('p'), iriO),
              AF.createPattern(iriS, DF.variable('p1'), iriO),
            ),
          ],
        ),
      )).toEqual([ DF.variable('p1') ]);
    });
  });

  describe('estimateOperationCardinality', () => {
    const operation = AF.createPattern(DF.variable('s'), DF.variable('p'), DF.variable('o'));

    it('should return existing estimate from cache when available', async() => {
      const key = await source.operationToNormalizedCountQuery(operation);
      const cardinality: QueryResultCardinality = {
        type: 'estimate',
        value: 987654,
        dataset: url,
      };
      (<Map<string, QueryResultCardinality>>(<any>source).cache).set(key, cardinality);
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual(cardinality);
    });

    it('should return infinity without dataset metadata available', async() => {
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual({
        type: 'estimate',
        value: Number.POSITIVE_INFINITY,
        dataset: url,
      });
    });

    it('should return cardinality from default graph dataset if available', async() => {
      const defaultGraphUri = 'ex:defaultDataset';
      const defaultGraphCardinality: QueryResultCardinality = {
        type: 'estimate',
        value: 123,
        dataset: defaultGraphUri,
      };
      const defaultGraph: IDataset = {
        uri: defaultGraphUri,
        source: url,
        getCardinality: jest.fn().mockReturnValue(defaultGraphCardinality),
      };
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        { defaultGraph: defaultGraphUri, datasets: [ defaultGraph ]},
      );
      expect(defaultGraph.getCardinality).not.toHaveBeenCalled();
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual({
        type: 'estimate',
        value: 123,
        dataset: url,
      });
      expect(defaultGraph.getCardinality).toHaveBeenCalledTimes(1);
    });

    it('should return exact 0 with default graph defined but not available', async() => {
      const defaultGraphUri = 'ex:defaultDataset';
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        { defaultGraph: defaultGraphUri, datasets: []},
      );
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual({
        type: 'exact',
        value: 0,
        dataset: url,
      });
    });

    it('should return exact sum for union default graph over exact cardinalities', async() => {
      const graphs: IDataset[] = [
        {
          uri: 'ex:g1',
          source: url,
          getCardinality: jest.fn().mockReturnValue({ type: 'exact', value: 1, dataset: 'ex:g1' }),
        },
        {
          uri: 'ex:g2',
          source: url,
          getCardinality: jest.fn().mockReturnValue({ type: 'exact', value: 2, dataset: 'ex:g2' }),
        },
      ];
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        { unionDefaultGraph: true, datasets: graphs },
      );
      expect(graphs[0].getCardinality).not.toHaveBeenCalled();
      expect(graphs[1].getCardinality).not.toHaveBeenCalled();
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual({
        type: 'exact',
        value: 3,
        dataset: url,
      });
      expect(graphs[0].getCardinality).toHaveBeenCalledTimes(1);
      expect(graphs[1].getCardinality).toHaveBeenCalledTimes(1);
    });

    it('should return estimate sum for union default graph over mixed cardinality estimates', async() => {
      const graphs: IDataset[] = [
        {
          uri: 'ex:g1',
          source: url,
          getCardinality: jest.fn().mockReturnValue({ type: 'exact', value: 2, dataset: 'ex:g1' }),
        },
        {
          uri: 'ex:g2',
          source: url,
          getCardinality: jest.fn().mockReturnValue({ type: 'estimate', value: 3, dataset: 'ex:g2' }),
        },
      ];
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10,
        true,
        true,
        0,
        false,

        { unionDefaultGraph: true, datasets: graphs },
      );
      expect(graphs[0].getCardinality).not.toHaveBeenCalled();
      expect(graphs[1].getCardinality).not.toHaveBeenCalled();
      await expect(source.estimateOperationCardinality(operation)).resolves.toEqual({
        type: 'estimate',
        value: 5,
        dataset: url,
      });
      expect(graphs[0].getCardinality).toHaveBeenCalledTimes(1);
      expect(graphs[1].getCardinality).toHaveBeenCalledTimes(1);
    });

    it('should shortcut to estimate 1 when operation uses property features', async() => {
      jest.spyOn(source, 'operationUsesPropertyFeatures').mockReturnValue(true);
      jest.spyOn(source, 'operationToNormalizedCountQuery');
      await expect(source.estimateOperationCardinality(AF.createNop())).resolves.toEqual({
        type: 'estimate',
        value: 1,
        dataset: url,
      });
      expect(source.operationToNormalizedCountQuery).not.toHaveBeenCalled();
      expect(source.operationUsesPropertyFeatures).toHaveBeenCalledTimes(1);
    });
  });

  describe('operationUsesPropertyFeatures', () => {
    const propertyFeature = DF.namedNode('ex:propertyFeature');

    it('should shortcut to false if source has no property features defined', () => {
      expect(source.operationUsesPropertyFeatures(AF.createNop())).toBeFalsy();
    });

    it('should return false if source and query do not share property features', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPattern(DF.variable('s'), DF.namedNode('ex:p'), DF.variable('o'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeFalsy();
    });

    it('should return true if source and query share property features', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPattern(DF.variable('s'), propertyFeature, DF.variable('o'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeTruthy();
    });

    it('should return true if source and query share property features in property path links', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPath(DF.variable('s'), AF.createLink(propertyFeature), DF.variable('params'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeTruthy();
    });

    it('should return false if source and query do not share property features in property path links', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPath(DF.variable('s'), AF.createLink(DF.namedNode('.ex:p')), DF.variable('params'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeFalsy();
    });

    it('should return true if source and query share property features in property path nps', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPath(DF.variable('s'), AF.createNps([ propertyFeature ]), DF.variable('params'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeTruthy();
    });

    it('should return false if source and query do not share property features in property path nps', () => {
      source = new QuerySourceSparql(
        url,
        url,
        ctx,
        mediatorHttp,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        true,
        true,
        0,
        false,

        { propertyFeatures: [ propertyFeature.value ]},
      );
      const operation = AF.createPath(DF.variable('s'), AF.createNps([ DF.namedNode('ex:p') ]), DF.variable('params'));
      expect(source.operationUsesPropertyFeatures(operation)).toBeFalsy();
    });
  });

  describe('with endpoint restrictions', () => {
    const resultRestriction: IEndpointRestriction = { type: 'resultSize', maxValue: 2, enforcement: 'truncate' };
    const strictRateRestriction: IEndpointRestriction = { type: 'rate', maxValue: 1, windowDuration: 60_000 };
    const looseRateRestriction: IEndpointRestriction = { type: 'rate', maxValue: 60, windowDuration: 60_000 };

    /**
     * Create a mediator for an endpoint that has the given number of results for every query,
     * and that respects LIMIT and OFFSET, unless configured otherwise.
     * @param total The number of results.
     * @param ignoreLimit If LIMIT and OFFSET should be ignored.
     */
    function createPagingMediator(total: number, ignoreLimit = false): any {
      return {
        mediate: jest.fn((action: any) => {
          const query = new URLSearchParams(action.init.body.toString()).get('query')!;
          if (isCountQuery(query)) {
            return {
              headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
              body: Readable.from([ JSON.stringify({
                head: { vars: [ 'count' ]},
                results: { bindings: [{ count: { type: 'literal', value: `${total}` }}]},
              }) ]),
              ok: true,
            };
          }
          const limit = /LIMIT (\d+)/u.exec(query);
          const offset = /OFFSET (\d+)/u.exec(query);
          const start = offset && !ignoreLimit ? Number(offset[1]) : 0;
          const end = limit && !ignoreLimit ? Math.min(total, start + Number(limit[1])) : total;
          const bindings = [];
          for (let i = start; i < end; i++) {
            bindings.push({ p: { type: 'uri', value: `p${i}` }});
          }
          return {
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ JSON.stringify({ head: { vars: [ 'p' ]}, results: { bindings }}) ]),
            ok: true,
          };
        }),
      };
    }

    function createSource(
      mediator: any,
      metadata: Record<string, any>,
      restrictionAwarePlanning?: boolean,
      cardinalityCountQueries = false,
    ): QuerySourceSparql {
      return new QuerySourceSparql(
        url,
        url,
        ctx,
        mediator,
        mediatorQuerySerialize,
        'values',
        DF,
        AF,
        BF,
        false,
        64,
        10000,
        cardinalityCountQueries,
        false,
        0,
        false,
        metadata,
        restrictionAwarePlanning,
      );
    }

    function getQueries(mediator: any): string[] {
      return mediator.mediate.mock.calls
        .map((call: any) => new URLSearchParams(call[0].init.body.toString()).get('query'));
    }

    function expectedBindings(count: number): RDF.Bindings[] {
      return Array.from({ length: count }, (_, i) => BF.fromRecord({ p: DF.namedNode(`p${i}`) }));
    }

    const pattern = AF.createPattern(iriS, DF.variable('p'), iriO);
    const patternQuery = `<${testUrl('s')}> ?p <${testUrl('o')}> .`;

    describe('getResultLimit', () => {
      it('should return the lowest result size limit', () => {
        expect(QuerySourceSparql.getResultLimit([
          { type: 'resultSize', maxValue: 10_000 },
          { type: 'resultSize', maxValue: 50_000 },
          { type: 'resultSize', maxValue: 0 },
          { type: 'resultSize' },
          { type: 'rate', maxValue: 1 },
        ])).toBe(10_000);
      });

      it('should return undefined without result size limits', () => {
        expect(QuerySourceSparql.getResultLimit([ looseRateRestriction ])).toBeUndefined();
      });
    });

    describe('getRequestInterval', () => {
      it('should return the longest interval between requests', () => {
        expect(QuerySourceSparql.getRequestInterval([
          looseRateRestriction,
          { type: 'quota', maxValue: 1_000, windowDuration: 86_400_000 },
          { type: 'rate', maxValue: 0, windowDuration: 60_000 },
          { type: 'rate', windowDuration: 60_000 },
          { type: 'rate', maxValue: 1 },
          { type: 'concurrentRequests', maxValue: 1 },
        ])).toBe(86_400);
      });

      it('should return undefined without rate limits', () => {
        expect(QuerySourceSparql.getRequestInterval([ resultRestriction ])).toBeUndefined();
      });
    });

    describe('isLimitedTo', () => {
      it('should be true for slices within the limit', () => {
        expect(QuerySourceSparql.isLimitedTo(AF.createSlice(pattern, 5, 2), 2)).toBeTruthy();
      });

      it('should be false for slices beyond the limit', () => {
        expect(QuerySourceSparql.isLimitedTo(AF.createSlice(pattern, 0, 3), 2)).toBeFalsy();
      });

      it('should be false for slices without limit', () => {
        expect(QuerySourceSparql.isLimitedTo(AF.createSlice(pattern, 5), 2)).toBeFalsy();
      });

      it('should be false for other operations', () => {
        expect(QuerySourceSparql.isLimitedTo(pattern, 2)).toBeFalsy();
      });
    });

    it('should pass the restrictions in the context of requests', async() => {
      const restrictions = [ resultRestriction, strictRateRestriction ];
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions }, false);
      const stream = source.queryBindings(pattern, ctx);
      await expect(stream).toEqualBindingsStream(expectedBindings(3));
      expect(mediator.mediate).toHaveBeenCalledTimes(1);
      expect(mediator.mediate.mock.calls[0][0].context.get(KeysHttp.endpointRestrictions)).toBe(restrictions);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toEqual({
        state: expect.any(MetadataValidationState),
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
        variables: [{ variable: DF.variable('p'), canBeUndef: false }],
      });
    });

    it('should not pass empty restrictions in the context of requests', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: []});
      await expect(source.queryBindings(pattern, ctx)).toEqualBindingsStream(expectedBindings(3));
      expect(mediator.mediate.mock.calls[0][0].context.has(KeysHttp.endpointRestrictions)).toBeFalsy();
    });

    it('should request results in pages until a page is incomplete', async() => {
      const mediator = createPagingMediator(5);
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      await expect(source.queryBindings(pattern, ctx)).toEqualBindingsStream(expectedBindings(5));
      expect(getQueries(mediator)).toEqual([
        `SELECT ?p WHERE { ${patternQuery} } LIMIT 2`,
        `SELECT ?p WHERE { ${patternQuery} } LIMIT 2 OFFSET 2`,
        `SELECT ?p WHERE { ${patternQuery} } LIMIT 2 OFFSET 4`,
      ]);
    });

    it('should request results in pages until a page is empty', async() => {
      const mediator = createPagingMediator(4);
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      await expect(source.queryBindings(pattern, ctx)).toEqualBindingsStream(expectedBindings(4));
      expect(mediator.mediate).toHaveBeenCalledTimes(3);
    });

    it('should stop requesting pages if the endpoint ignores the page size', async() => {
      const mediator = createPagingMediator(5, true);
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      await expect(source.queryBindings(pattern, ctx)).toEqualBindingsStream(expectedBindings(5));
      expect(mediator.mediate).toHaveBeenCalledTimes(1);
    });

    it('should request pages of projections without projecting them again', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      const operation = AF.createProject(pattern, [ DF.variable('p') ]);
      await expect(source.queryBindings(operation, ctx)).toEqualBindingsStream(expectedBindings(3));
      expect(getQueries(mediator)).toEqual([
        `SELECT ?p WHERE { ${patternQuery} } LIMIT 2`,
        `SELECT ?p WHERE { ${patternQuery} } LIMIT 2 OFFSET 2`,
      ]);
    });

    it('should not request pages for operations that are limited within the page size', async() => {
      const mediator = createPagingMediator(5);
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      const operation = AF.createSlice(AF.createProject(pattern, [ DF.variable('p') ]), 0, 2);
      await expect(source.queryBindings(operation, ctx)).toEqualBindingsStream(expectedBindings(2));
      expect(mediator.mediate).toHaveBeenCalledTimes(1);
      expect(getQueries(mediator)[0]).toContain('LIMIT 2');
      expect(getQueries(mediator)[0]).not.toContain('OFFSET');
    });

    it('should emit an error if a later page fails', async() => {
      const pagingMediator = createPagingMediator(5);
      const mediator = {
        mediate: jest.fn()
          .mockImplementationOnce((action: any) => pagingMediator.mediate(action))
          .mockRejectedValueOnce(new Error('page error')),
      };
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      await expect(source.queryBindings(pattern, ctx).toArray()).rejects.toThrow('page error');
      expect(mediator.mediate).toHaveBeenCalledTimes(2);
    });

    describe('with many pages', () => {
      const singleResultRestriction: IEndpointRestriction = { type: 'resultSize', maxValue: 1 };

      /**
       * Read all results from an endpoint with the given number of results, in pages of a single result.
       * @param total The number of results.
       * @return The number of results that were read, and the time it took in milliseconds.
       */
      async function readPagesOfOne(total: number): Promise<{ results: number; time: number }> {
        source = createSource(createPagingMediator(total), { restrictions: [ singleResultRestriction ]});
        const start = performance.now();
        const results = await source.queryBindings(pattern, ctx).toArray();
        return { results: results.length, time: performance.now() - start };
      }

      it('should read pages in linear time', async() => {
        const few = await readPagesOfOne(1_000);
        const many = await readPagesOfOne(5_000);
        expect(few.results).toBe(1_000);
        expect(many.results).toBe(5_000);
        // Five times as many pages should take about five times as long,
        // instead of 25 times if every page adds to the iterators that later results pass through.
        expect(many.time / few.time).toBeLessThan(12);
      }, 60_000);

      it('should emit a single error if a late page fails', async() => {
        const pagingMediator = createPagingMediator(5_000);
        const error = new Error('late page error');
        const mediator = {
          mediate: jest.fn((action: any) => {
            const query = new URLSearchParams(action.init.body.toString()).get('query')!;
            return Number(/OFFSET (\d+)/u.exec(query)?.[1] ?? 0) >= 4_000 ?
              Promise.reject(error) :
              pagingMediator.mediate(action);
          }),
        };
        source = createSource(mediator, { restrictions: [ singleResultRestriction ]});
        const stream = source.queryBindings(pattern, ctx);
        const onError = jest.fn();
        stream.on('error', onError);
        await expect(stream.toArray()).rejects.toThrow(error);
        await new Promise(resolve => setImmediate(resolve));
        expect(onError).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(error);
        expect(mediator.mediate).toHaveBeenCalledTimes(4_001);
      }, 60_000);
    });

    it('should emit an error if a later page cannot be parsed', async() => {
      const pagingMediator = createPagingMediator(5);
      const mediator = {
        mediate: jest.fn()
          .mockImplementationOnce((action: any) => pagingMediator.mediate(action))
          .mockImplementationOnce(() => ({
            headers: new Headers({ 'Content-Type': 'application/sparql-results+json' }),
            body: Readable.from([ '{ "head": { "vars": [ "p" ]}, "results": { "bindings": [ invalid' ]),
            ok: true,
          })),
      };
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      await expect(source.queryBindings(pattern, ctx).toArray()).rejects.toThrow('Unexpected');
      expect(mediator.mediate).toHaveBeenCalledTimes(2);
    });

    it('should discard a page that arrives after the results are destroyed', async() => {
      const pagingMediator = createPagingMediator(5);
      let respond: () => void;
      const mediator = { mediate: jest.fn() };
      const requested = new Promise<void>((resolveRequested) => {
        mediator.mediate.mockImplementation((action: any) => {
          resolveRequested();
          return new Promise((resolve) => {
            respond = () => resolve(pagingMediator.mediate(action));
          });
        });
      });
      source = createSource(mediator, { restrictions: [ resultRestriction ]});
      const queryBindingsRemote = jest.spyOn(source, 'queryBindingsRemote');
      const stream = source.queryBindings(pattern, ctx);
      const onData = jest.fn();
      stream.on('data', onData);
      await requested;

      stream.destroy();
      respond!();
      const page = await queryBindingsRemote.mock.results[0].value;
      await new Promise(resolve => setImmediate(resolve));
      expect(page.done).toBeTruthy();
      expect(onData).not.toHaveBeenCalled();
      expect(mediator.mediate).toHaveBeenCalledTimes(1);
    });

    it('should start the timeout of count requests once they are sent', async() => {
      jest.useFakeTimers();
      let rejectCount: (error: Error) => void;
      const mediator: any = {
        mediate: jest.fn(() => new Promise((_, reject) => {
          rejectCount = reject;
        })),
      };
      source = createSource(mediator, { restrictions: [ looseRateRestriction ]}, true, true);
      const stream = source.queryBindings(pattern, ctx);
      let metadata: any;
      stream.getProperty('metadata', (value) => {
        metadata = value;
      });
      await jest.advanceTimersByTimeAsync(20_000);
      expect(metadata).toBeUndefined();
      const countContext: IActionContext = mediator.mediate.mock.calls[0][0].context;
      expect(countContext.get(KeysHttp.httpTimeout)).toBe(10_000);
      expect(countContext.get(KeysHttp.httpBodyTimeout)).toBe(true);
      expect(countContext.has(KeysHttp.httpAbortSignal)).toBeFalsy();

      rejectCount!(Object.assign(new Error('timed out'), { name: 'TimeoutError' }));
      await jest.advanceTimersByTimeAsync(0);
      expect(metadata).toEqual({
        state: expect.any(MetadataValidationState),
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
        requestTime: 1_000,
        variables: [{ variable: DF.variable('p'), canBeUndef: false }],
      });
      jest.useRealTimers();
    });

    it('should keep a lower HTTP timeout for count requests', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: [ looseRateRestriction ]}, true, true);
      const stream = source.queryBindings(pattern, ctx.set(KeysHttp.httpTimeout, 5_000));
      await expect(stream).toEqualBindingsStream(expectedBindings(3));
      const countCall = mediator.mediate.mock.calls
        .find((call: any) => isCountQuery(new URLSearchParams(call[0].init.body.toString()).get('query')!));
      expect(countCall[0].context.get(KeysHttp.httpTimeout)).toBe(5_000);
    });

    it('should emit the request time and skip count queries for strict rate limits', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: [ strictRateRestriction ]}, true, true);
      const stream = source.queryBindings(pattern, ctx);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toEqual({
        state: expect.any(MetadataValidationState),
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
        requestTime: 60_000,
        variables: [{ variable: DF.variable('p'), canBeUndef: false }],
      });
      await expect(stream).toEqualBindingsStream(expectedBindings(3));
      expect(getQueries(mediator).some(isCountQuery)).toBeFalsy();
    });

    it('should emit the request time and send count queries for loose rate limits', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: [ looseRateRestriction ]}, true, true);
      const stream = source.queryBindings(pattern, ctx);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toEqual({
        state: expect.any(MetadataValidationState),
        cardinality: { type: 'exact', value: 3, dataset: url },
        requestTime: 1_000,
        variables: [{ variable: DF.variable('p'), canBeUndef: false }],
      });
      await expect(stream).toEqualBindingsStream(expectedBindings(3));
      expect(getQueries(mediator).some(isCountQuery)).toBeTruthy();
    });

    it('should emit the request time if metadata cannot be determined', async() => {
      const mediator = createPagingMediator(3);
      source = createSource(mediator, { restrictions: [ looseRateRestriction ]}, true, true);
      jest.spyOn(source, 'operationToNormalizedCountQuery').mockRejectedValue(new Error('count error'));
      const stream = source.queryBindings(pattern, ctx);
      await expect(new Promise(resolve => stream.getProperty('metadata', resolve))).resolves.toEqual({
        state: expect.any(MetadataValidationState),
        cardinality: { type: 'estimate', value: Number.POSITIVE_INFINITY, dataset: url },
        requestTime: 1_000,
        variables: [],
      });
    });
  });
});
