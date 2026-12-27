import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import express, { type ErrorRequestHandler, type Express, type NextFunction, type Request, type Response } from 'express';
import { openapi, schemas } from './openapi.ts';

export const TOKEN = 'sample-shop-token';
/** The user that TOKEN belongs to. */
const ME = 1;

interface Row {
  id: number;
  [field: string]: unknown;
}
export interface Store {
  users: Row[];
  products: Row[];
  orders: Row[];
}
export const seed = (): Store => ({
  users: [{ id: 1, name: 'Ada', email: 'ada@example.com', age: 36 }, { id: 2, name: 'Grace', email: 'grace@example.com', age: 45 }],
  products: [{ id: 1, name: 'Desk lamp', price: 24.5, category: 'tool' }, { id: 2, name: 'Chess set', price: 40, category: 'game' }],
  orders: [{ id: 1, userId: 1, productId: 1, quantity: 2 }, { id: 2, userId: 2, productId: 2, quantity: 1 }],
});

const ajv = new Ajv2020({ strict: false });
addFormats.default(ajv);
const newProduct = ajv.compile(schemas.NewProduct);
const newOrder = ajv.compile(schemas.NewOrder);
// BUG 1: the age limits from the docs are missing here.
const newUser = ajv.compile({ ...schemas.NewUser, properties: { ...schemas.NewUser.properties, age: { type: 'integer' } } });

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function add(rows: Row[], fields: object): Row {
  const row = { ...fields, id: Math.max(0, ...rows.map((r) => r.id)) + 1 };
  rows.push(row);
  return row;
}
function check(validate: ValidateFunction, body: unknown): object {
  if (!validate(body)) throw new HttpError(400, ajv.errorsText(validate.errors, { dataVar: 'body' }));
  return body as object;
}
function idOf(req: Request): number {
  const id = Number(req.params.id);
  if (!/^\d+$/.test(String(req.params.id)) || !Number.isSafeInteger(id) || id < 1) throw new HttpError(400, 'The ID must be a positive whole number.');
  return id;
}
function find(rows: Row[], id: number): Row {
  const row = rows.find((r) => r.id === id);
  if (!row) throw new HttpError(404, 'There is no record with this ID.');
  return row;
}
function needsToken(req: Request, _res: Response, next: NextFunction): void {
  if (req.get('authorization') !== `Bearer ${TOKEN}`) throw new HttpError(401, 'A valid token is needed.');
  next();
}
/** Answers 405 for every method that a path does not have. */
const only = (methods: string) => (_req: Request, res: Response) => void res.set('Allow', methods).status(405).json({ error: `Use ${methods}.` });

/** A small shop with bugs planted on purpose. Each is marked BUG. Never put it on a public server. */
export function createSampleApp(store: Store): Express {
  const app = express().disable('x-powered-by');
  app.use((req, _res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && !req.is('application/json')) throw new HttpError(415, 'Send JSON, with the Content-Type application/json.');
    next();
  }, express.json());

  app.get('/openapi.json', (_req, res) => void res.json(openapi));

  app.route('/users')
    .get((_req, res) => void res.json(store.users))
    .post((req, res) => {
      // BUG 2: crashes when there is no email.
      const email = req.body.email.toLowerCase();
      res.status(201).json(add(store.users, { ...check(newUser, req.body), email }));
    })
    .all(only('GET, POST'));

  app.route('/users/:id')
    .get((req, res) => {
      const id = idOf(req);
      const user = store.users.find((u) => u.id === id)!;
      // BUG 3: crashes when there is no such user. BUG 4: age is sent as text.
      res.json({ ...user, id: user.id, ...(user.age === undefined ? {} : { age: String(user.age) }) });
    })
    // BUG 5: the docs ask for a token, but nothing checks it.
    .delete((req, res) => {
      const user = find(store.users, idOf(req));
      store.users.splice(store.users.indexOf(user), 1);
      res.status(204).end();
    })
    .all(only('GET, DELETE'));

  app.route('/products')
    .get((_req, res) => void res.json(store.products))
    .post(needsToken, (req, res) => void res.status(201).json(add(store.products, check(newProduct, req.body))))
    .all(only('GET, POST'));

  app.route('/products/:id')
    .get((req, res) => void res.json(find(store.products, idOf(req))))
    .put(needsToken, (req, res) => {
      const product = find(store.products, idOf(req));
      const changed = { ...check(newProduct, req.body), id: product.id };
      store.products[store.products.indexOf(product)] = changed;
      res.json(changed);
    })
    .all(only('GET, PUT'));

  app.route('/orders')
    .get(needsToken, (_req, res) => void res.json(store.orders.filter((o) => o.userId === ME)))
    .post(needsToken, (req, res) => {
      const order = check(newOrder, req.body) as { productId: number };
      if (!store.products.some((p) => p.id === order.productId)) throw new HttpError(400, 'There is no product with this ID.');
      res.status(201).json(add(store.orders, { ...order, userId: ME }));
    })
    .all(only('GET, POST'));

  // BUG 6: sends any order, without checking whose it is.
  app.route('/orders/:id')
    .get(needsToken, (req, res) => void res.json(find(store.orders, idOf(req))))
    .all(only('GET'));

  app.route('/search')
    .get((req, res) => {
      const { q } = req.query;
      if (typeof q !== 'string' || !q || q.length > 100) throw new HttpError(400, 'q must have 1 to 100 characters.');
      // BUG 7: acts as if q were pasted into a query. There is no database here, so the error is imitated.
      if (q.includes("'")) return void res.status(500).json({ error: `SQLITE_ERROR: near "${q.slice(q.indexOf("'"), q.indexOf("'") + 10)}": syntax error` });
      res.json(store.products.filter((p) => String(p.name).toLowerCase().includes(q.toLowerCase())));
    })
    .all(only('GET'));

  app.route('/reports/daily')
    // BUG 8: fails every time.
    .get((_req, res) => void res.status(500).json({ error: 'Something went wrong.' }))
    .all(only('GET'));

  app.use(() => {
    throw new HttpError(404, 'There is no such address.');
  });

  const onError: ErrorRequestHandler = (error: Error & { status?: number }, _req, res, _next) => {
    if (error.status && error.status < 500) return void res.status(error.status).json({ error: error.message });
    // BUG 9: shows the stack trace to the caller.
    res.status(500).json({ error: error.message, stack: error.stack });
  };
  app.use(onError);
  return app;
}
