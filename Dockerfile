FROM node:alpine
COPY index.js package.json /app/
WORKDIR /app
CMD node index
