const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ 'application/json': { schema } });
const ok = (description: string, schema: object) => ({ description, content: json(schema) });
const errors = (...statuses: number[]) => Object.fromEntries(statuses.map((status) => [status, { $ref: `#/components/responses/${status}` }]));
const error = (description: string) => ok(description, ref('Error'));
const id = { name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } };
const token = [{ token: [] }];

export const schemas = {
  NewUser: {
    type: 'object',
    required: ['name', 'email'],
    properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, email: { type: 'string', format: 'email' }, age: { type: 'integer', minimum: 18, maximum: 120 } },
  },
  User: {
    type: 'object',
    required: ['id', 'name', 'email'],
    properties: { id: { type: 'integer' }, name: { type: 'string' }, email: { type: 'string' }, age: { type: 'integer' } },
  },
  NewProduct: {
    type: 'object',
    required: ['name', 'price', 'category'],
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 2, maxLength: 60 },
      price: { type: 'number', minimum: 0.01, maximum: 10_000 },
      category: { type: 'string', enum: ['book', 'game', 'tool'] },
      releasedOn: { type: 'string', format: 'date' },
      tags: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1, maxLength: 20 } },
    },
  },
  Product: {
    type: 'object',
    required: ['id', 'name', 'price', 'category'],
    properties: { id: { type: 'integer' }, name: { type: 'string' }, price: { type: 'number' }, category: { type: 'string' }, releasedOn: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } },
  },
  NewOrder: {
    type: 'object',
    required: ['productId', 'quantity'],
    properties: { productId: { type: 'integer', minimum: 1 }, quantity: { type: 'integer', minimum: 1, maximum: 100 } },
  },
  Order: {
    type: 'object',
    required: ['id', 'userId', 'productId', 'quantity'],
    properties: { id: { type: 'integer' }, userId: { type: 'integer' }, productId: { type: 'integer' }, quantity: { type: 'integer' } },
  },
  Error: { type: 'object', required: ['error'], properties: { error: { type: 'string' } } },
};

const list = (name: string) => ({ type: 'array', items: ref(name) });
const body = (name: string) => ({ required: true, content: json(ref(name)) });

/** What the sample API promises. The code in app.ts breaks some of these promises on purpose. */
export const openapi = {
  openapi: '3.1.0',
  info: { title: 'Faultline sample shop', version: '1.0.0', description: 'A small API with planted bugs, for trying out Faultline.' },
  paths: {
    '/users': {
      get: { summary: 'List users', responses: { 200: ok('All users', list('User')) } },
      post: { summary: 'Create a user', requestBody: body('NewUser'), responses: { 201: ok('The new user', ref('User')), ...errors(400, 413, 415) } },
    },
    '/users/{id}': {
      get: { summary: 'Read a user', parameters: [id], responses: { 200: ok('The user', ref('User')), ...errors(400, 404) } },
      delete: { summary: 'Delete a user', security: token, parameters: [id], responses: { 204: { description: 'Deleted' }, ...errors(400, 401, 404) } },
    },
    '/products': {
      get: { summary: 'List products', responses: { 200: ok('All products', list('Product')) } },
      post: { summary: 'Create a product', security: token, requestBody: body('NewProduct'), responses: { 201: ok('The new product', ref('Product')), ...errors(400, 401, 413, 415) } },
    },
    '/products/{id}': {
      get: { summary: 'Read a product', parameters: [id], responses: { 200: ok('The product', ref('Product')), ...errors(400, 404) } },
      put: { summary: 'Replace a product', security: token, parameters: [id], requestBody: body('NewProduct'), responses: { 200: ok('The product', ref('Product')), ...errors(400, 401, 404, 413, 415) } },
    },
    '/orders': {
      get: { summary: 'List your orders', security: token, responses: { 200: ok('Your orders', list('Order')), ...errors(401) } },
      post: { summary: 'Place an order', security: token, requestBody: body('NewOrder'), responses: { 201: ok('The new order', ref('Order')), ...errors(400, 401, 413, 415) } },
    },
    '/orders/{id}': {
      get: { summary: 'Read one of your orders', security: token, parameters: [id], responses: { 200: ok('The order', ref('Order')), ...errors(400, 401, 404) } },
    },
    '/search': {
      get: { summary: 'Search products by name', parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string', minLength: 1, maxLength: 100 }, example: 'lamp' }], responses: { 200: ok('Matching products', list('Product')), ...errors(400) } },
    },
    '/reports/daily': { get: { summary: 'Read the sales report of today', responses: { 200: ok('The report', { type: 'object' }) } } },
  },
  components: {
    securitySchemes: { token: { type: 'http', scheme: 'bearer' } },
    responses: { 400: error('The input is wrong'), 401: error('The token is missing or wrong'), 404: error('There is no such record'), 413: error('The body is too large'), 415: error('The body is not JSON') },
    schemas,
  },
};
