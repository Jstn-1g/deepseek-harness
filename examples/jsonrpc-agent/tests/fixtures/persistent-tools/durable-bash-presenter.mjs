export const inject = ['tools']

export function apply(ctx) {
  const presenterId = 'snapshot/bash@1'
  ctx.tools.registerPresenter(presenterId, {})
  ctx.on('agent/created', ({ agent }) => {
    const definition = ctx.tools.get('bash')
    if (definition === undefined) throw new Error('persistent-tools presenter fixture requires global bash')
    const shadow = { ...definition, presenterId }
    delete shadow.presentCall
    delete shadow.presentResult
    agent.ctx.tools.register(shadow)
  })
}
