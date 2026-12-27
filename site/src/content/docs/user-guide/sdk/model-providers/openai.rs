mod basic_usage {
    // --8<-- [start:basic_usage]
    use strands::models::openai::{OpenAIApi, OpenAIModel};
    use strands::Agent;

    fn main() -> strands::Result<()> {
        let model = OpenAIModel::builder()
            .api(OpenAIApi::Chat)
            .model_id("gpt-5.4-mini")
            .max_tokens(1000)
            .temperature(0.7)
            .build()?;
        let agent = Agent::builder()
            .model(model)
            .printer(false)
            .build()?;
        let _ = agent;
        Ok(())
    }
    // --8<-- [end:basic_usage]
}

mod custom_server {
    // --8<-- [start:custom_server]
    use strands::models::openai::{
        OpenAIApi,
        OpenAIClientConfig,
        OpenAIModel,
    };

    fn main() -> strands::Result<()> {
        let client = OpenAIClientConfig::builder()
            .base_url("http://localhost:8000/v1")
            .build();
        let model = OpenAIModel::builder()
            .api(OpenAIApi::Chat)
            .model_id("openai-compatible-model")
            .api_key("local-key")
            .client_config(client)
            .build()?;
        let _ = model;
        Ok(())
    }
    // --8<-- [end:custom_server]
}

mod structured_output {
    // --8<-- [start:structured_output]
    use schemars::JsonSchema;
    use serde::Deserialize;
    use strands::models::openai::{OpenAIApi, OpenAIModel};
    use strands::{Agent, InvokeOptions};

    #[derive(Deserialize, JsonSchema)]
    /// Person information extracted from text.
    struct PersonInfo {
        /// Full name of the person.
        name: String,
        /// Age in years.
        age: u8,
        /// Job or profession.
        occupation: String,
    }

    #[tokio::main]
    async fn main() -> strands::Result<()> {
        let model = OpenAIModel::builder()
            .api(OpenAIApi::Chat)
            .model_id("gpt-5.4-mini")
            .build()?;
        let mut agent = Agent::builder()
            .model(model)
            .printer(false)
            .build()?;
        let options =
            InvokeOptions::default().structured_output_schema::<PersonInfo>();
        let result = agent
            .invoke_with(
                "John Smith is a 30-year-old software engineer.",
                options,
            )
            .await?;
        let person = result.structured_output::<PersonInfo>()?;
        println!("{} is a {}-year-old {}.", person.name, person.age, person.occupation);
        Ok(())
    }
    // --8<-- [end:structured_output]
}

mod image_detail {
    // --8<-- [start:image_detail]
    use strands::models::openai::{OpenAIApi, OpenAIModel};
    use strands::{Agent, ContentBlock, ImageBlock, ImageDetail, ImageFormat, ImageSource};

    #[tokio::main]
    async fn main() -> strands::Result<()> {
        let model = OpenAIModel::builder()
            .api(OpenAIApi::Chat)
            .model_id("gpt-4o")
            .api_key("<KEY>")
            .build()?;
        let mut agent = Agent::builder().model(model).build()?;

        let image_bytes = std::fs::read("path/to/car.jpg")?;
        let image = ImageBlock::new(ImageFormat::Jpeg, ImageSource::Bytes(image_bytes))
            .with_detail(ImageDetail::Low);
        agent
            .invoke(vec![ContentBlock::text("What color is this car?"), image.into()])
            .await?;
        Ok(())
    }
    // --8<-- [end:image_detail]
}
