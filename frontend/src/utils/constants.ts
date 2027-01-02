// Use explicit staging hostname labels. Localhost still uses the public
// mainnet service. Neither a query string nor a path can change the network.
const staging = /^staging[.-]/i.test(window.location.hostname)
export default staging
  ? { messageboxURL: 'https://staging-messagebox.babbage.systems', networkPreset: 'teratestnet' as const }
  : { messageboxURL: 'https://messagebox.babbage.systems', networkPreset: 'mainnet' as const }
