/**
 * @apiDefine Login
 * @apiHeader {String} Authorization The token.
 */

/**
 * @api {get} /papers/:id Read a paper
 * @apiName ReadPaper
 * @apiGroup Papers
 * @apiUse Login
 *
 * @apiParam {Number} id The ID.
 * @apiParam {String="full","short"} [view=short] How much to show.
 *
 * @apiSuccess {String} name The name.
 */
app.get('/papers/:id', read);

/**
 * @api {post} /papers Add a paper
 * @apiBody {String{2..40}} name The name.
 * @apiBody {Number{1-500}} [weight] Weight.
 * @apiBody {Object} [size] Size.
 * @apiBody {Number} size.width Width.
 * @apiParamExample {json} Request-Example:
 *     { "name": "Laid", "size": { "width": 210 } }
 */
app.post('/papers', add);
