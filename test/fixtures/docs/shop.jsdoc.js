/**
 * @openapi
 * components:
 *   schemas:
 *     Paper:
 *       type: object
 *       required: [name]
 *       properties:
 *         name: { type: string }
 */

/**
 * Reads a paper.
 * @openapi
 * /papers/{id}:
 *   get:
 *     summary: Read a paper
 *     parameters:
 *       - { name: id, in: path, required: true, schema: { type: integer } }
 *     responses:
 *       200:
 *         description: The paper
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/Paper' }
 */
app.get('/papers/:id', read);

/**
 * @swagger
 * /papers:
 *   post:
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { $ref: '#/components/schemas/Paper' }
 *     responses: { 201: { description: Added } }
 * /papers/{id}:
 *   delete:
 *     responses: { 204: { description: Gone } }
 */
