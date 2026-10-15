using System;
using System.Collections.Generic;
using System.Linq;
using Newtonsoft.Json.Linq;

namespace Exowatt.Phi.Setup
{
    public static class ManagedCatalog
    {
        public static JObject Create(string model)
        {
            if (!GatewayClient.ValidModelId(model)) throw new SetupException("Choose an available model.");
            return new JObject { ["providers"] = new JObject { ["exowatt"] = new JObject
            {
                ["baseUrl"] = GatewayClient.Origin + "/v1", ["api"] = "openai-completions",
                ["apiKey"] = "$EXOWATT_API_KEY", ["authHeader"] = true,
                ["models"] = new JArray(new JObject { ["id"] = model, ["name"] = model })
            } } };
        }
    }
}
