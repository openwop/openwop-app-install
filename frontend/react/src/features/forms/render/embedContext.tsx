/** The form embed seam (ADR 0339 §D2). The context itself lives in `site`, the
 *  package every build has: FrontPage provides it, and a build without `forms`
 *  must not import this one. Embedders that need forms anyway import it here. */
export { FormEmbedProvider, useFormEmbed, type FormEmbed } from '../../site/formEmbed.js';
