FROM python:3.12-slim
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app app
COPY specs/catalog.json specs/catalog.json
ENV PORT=8080
EXPOSE 8080
USER 1000
CMD ["python", "-m", "app.server"]
