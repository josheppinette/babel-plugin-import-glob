export const attributes = {
  a: 1,
  b: `two`,
  c: ['x', 'y']
} as const

const selected = true
export { selected }

const hidden = 'not exported'

export default { attributes, hidden }
